//! Opções da borda HTTP: proxies confiáveis, compressão, headers de segurança
//! e rate limit global. A CLI (flags e variáveis de ambiente) preenche estas
//! opções; um arquivo de configuração pode preencher as mesmas.

use std::net::IpAddr;
use std::str::FromStr;

use axum::http::{HeaderMap, HeaderName, HeaderValue, header};
use oxact_security::Quota;

/// Quais campos de [`HttpOptions`] vieram de uma flag ou variável de ambiente.
/// Esses vencem a seção `server` do `oxact.config.ts`; os outros a config
/// pode preencher (`AppConfig::apply_server_options`).
#[derive(Debug, Clone, Copy, Default)]
pub struct ExplicitHttp {
    pub compression: bool,
    pub compression_min_bytes: bool,
    pub csp: bool,
    pub csp_policy: bool,
    pub frame_options: bool,
    pub hsts: bool,
    pub rate_limit: bool,
}

/// Opções HTTP comuns a `start`, ao executável embutido e (em parte) ao `dev`.
#[derive(Debug, Clone, Default)]
pub struct HttpOptions {
    /// Proxies cujo `X-Forwarded-For` vale. Vazio: o IP do cliente é o do
    /// socket e o header é ignorado (ninguém consegue forjar o IP).
    pub trusted_proxies: Vec<Cidr>,
    pub compression: Compression,
    pub headers: SecurityHeaders,
    /// Rate limit por IP em todas as rotas (páginas, dados e actions; os
    /// arquivos estáticos ficam de fora). `None`: desligado.
    pub rate_limit: Option<Quota>,
    /// Uma linha JSON por requisição na saída padrão (`--access-log json`),
    /// com o IP já resolvido pelos proxies confiáveis.
    pub access_log: bool,
}

/// Compressão do HTML renderizado (os estáticos e o ISR já vêm comprimidos).
#[derive(Debug, Clone)]
pub struct Compression {
    pub enabled: bool,
    /// Respostas completas menores que isso saem sem compressão. Respostas em
    /// streaming têm o tamanho desconhecido e são sempre comprimidas.
    pub min_bytes: usize,
    /// Brotli: 4 e 5 são os níveis rápidos (11 é o dos estáticos, no build).
    /// Na página pesada do benchmark (80 KB), q4 custa ~0,33 ms e deixa 4,6%
    /// do tamanho; q5, ~0,5 ms e 4,0% (docs/BENCHMARKS.md).
    pub brotli_quality: u32,
    /// gzip 1: ~0,1 ms e 12% do tamanho; o 5 custa o mesmo que o brotli q4 e
    /// deixa o dobro de bytes que ele.
    pub gzip_level: u32,
    /// zstd 3: ~0,07 ms e 6,2% do tamanho.
    pub zstd_level: i32,
}

impl Default for Compression {
    fn default() -> Self {
        Self {
            enabled: true,
            min_bytes: 1024,
            brotli_quality: 4,
            gzip_level: 1,
            zstd_level: 3,
        }
    }
}

/// `Content-Security-Policy` das páginas.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CspMode {
    Off,
    /// `Content-Security-Policy-Report-Only`: o navegador só avisa no console.
    ReportOnly,
    /// `Content-Security-Policy`: o navegador bloqueia o que a política nega.
    Strict,
}

impl FromStr for CspMode {
    type Err = String;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "off" => Ok(Self::Off),
            "report-only" => Ok(Self::ReportOnly),
            "strict" => Ok(Self::Strict),
            other => Err(format!(
                "CSP inválida: {other} (use off, report-only ou strict)"
            )),
        }
    }
}

/// `X-Frame-Options` e `frame-ancestors`: quem pode pôr as páginas num iframe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameOptions {
    Deny,
    SameOrigin,
    /// Sem header: qualquer site pode embutir.
    Off,
}

impl FromStr for FrameOptions {
    type Err = String;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "deny" => Ok(Self::Deny),
            "sameorigin" | "same-origin" => Ok(Self::SameOrigin),
            "off" => Ok(Self::Off),
            other => Err(format!(
                "frame options inválido: {other} (use deny, sameorigin ou off)"
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct SecurityHeaders {
    pub csp: CspMode,
    /// Política própria no lugar da padrão; `{nonce}` vira o nonce da resposta.
    pub csp_policy: Option<String>,
    pub frame: FrameOptions,
    /// `Referrer-Policy`; `None` não envia o header.
    pub referrer_policy: Option<String>,
    /// `Strict-Transport-Security: max-age=<s>; includeSubDomains`. Só com
    /// HTTPS de ponta a ponta no domínio: o navegador lembra por `max-age`.
    pub hsts_max_age: Option<u64>,
}

impl Default for SecurityHeaders {
    fn default() -> Self {
        Self {
            csp: CspMode::Strict,
            csp_policy: None,
            frame: FrameOptions::SameOrigin,
            referrer_policy: Some("strict-origin-when-cross-origin".into()),
            hsts_max_age: None,
        }
    }
}

/// Faixa de IPs em notação CIDR (`10.0.0.0/8`, `::1/128`) ou um IP só.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cidr {
    network: IpAddr,
    prefix: u8,
}

impl FromStr for Cidr {
    type Err = String;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let value = value.trim();
        let invalid = || format!("CIDR inválido: {value:?}");
        let (ip, prefix) = match value.split_once('/') {
            Some((ip, prefix)) => (ip, Some(prefix)),
            None => (value, None),
        };
        let network: IpAddr = ip.parse().map_err(|_| invalid())?;
        let max = if network.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            Some(p) => p
                .parse::<u8>()
                .ok()
                .filter(|p| *p <= max)
                .ok_or_else(invalid)?,
            None => max,
        };
        Ok(Self { network, prefix })
    }
}

impl Cidr {
    pub fn contains(&self, ip: IpAddr) -> bool {
        // `::ffff:10.0.0.1` (socket IPv6 aceitando IPv4) é o mesmo cliente.
        let ip = ip.to_canonical();
        match (self.network.to_canonical(), ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = u32::MAX
                    .checked_shl(32 - u32::from(self.prefix))
                    .unwrap_or(0);
                u32::from(net) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = u128::MAX
                    .checked_shl(128 - u32::from(self.prefix))
                    .unwrap_or(0);
                u128::from(net) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

/// IP do cliente. Se o socket vem de um proxy confiável, lê o
/// `X-Forwarded-For` da direita para a esquerda e para no primeiro IP que não
/// é de um proxy confiável: os IPs à esquerda dele podem ter sido forjados pelo
/// próprio cliente. Sem proxies configurados, é sempre o IP do socket.
pub fn client_ip(peer: IpAddr, headers: &HeaderMap, trusted: &[Cidr]) -> IpAddr {
    let is_trusted = |ip: IpAddr| trusted.iter().any(|cidr| cidr.contains(ip));
    if trusted.is_empty() || !is_trusted(peer) {
        return peer;
    }
    let mut client = peer;
    // Vários headers equivalem a uma lista só, na ordem em que chegaram.
    let hops: Vec<&str> = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .collect();
    for hop in hops.iter().rev() {
        let Some(ip) = parse_hop(hop) else {
            // Entrada inválida: não dá para confiar no que vem antes dela.
            break;
        };
        client = ip;
        if !is_trusted(ip) {
            break;
        }
    }
    client
}

/// Uma entrada do XFF: `1.2.3.4`, `1.2.3.4:5678`, `2001:db8::1` ou `[2001:db8::1]:80`.
fn parse_hop(hop: &str) -> Option<IpAddr> {
    let hop = hop.trim();
    if let Ok(ip) = hop.parse() {
        return Some(ip);
    }
    if let Some(rest) = hop.strip_prefix('[') {
        return rest.split_once(']')?.0.parse().ok();
    }
    hop.rsplit_once(':')?.0.parse().ok()
}

/// Headers de segurança já montados, para não formatar a cada requisição.
#[derive(Debug)]
pub(crate) struct PreparedHeaders {
    fixed: Vec<(HeaderName, HeaderValue)>,
    csp: CspMode,
    /// Política com `{nonce}` no lugar do nonce.
    csp_template: String,
}

const CSP: HeaderName = header::CONTENT_SECURITY_POLICY;
const CSP_REPORT_ONLY: HeaderName = header::CONTENT_SECURITY_POLICY_REPORT_ONLY;

impl PreparedHeaders {
    pub(crate) fn new(options: &SecurityHeaders) -> anyhow::Result<Self> {
        let mut fixed = vec![(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        )];
        if let Some(policy) = &options.referrer_policy {
            fixed.push((
                header::REFERRER_POLICY,
                HeaderValue::from_str(policy)
                    .map_err(|_| anyhow::anyhow!("Referrer-Policy inválido"))?,
            ));
        }
        match options.frame {
            FrameOptions::Deny => {
                fixed.push((header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY")))
            }
            FrameOptions::SameOrigin => fixed.push((
                header::X_FRAME_OPTIONS,
                HeaderValue::from_static("SAMEORIGIN"),
            )),
            FrameOptions::Off => {}
        }
        if let Some(max_age) = options.hsts_max_age {
            fixed.push((
                header::STRICT_TRANSPORT_SECURITY,
                HeaderValue::from_str(&format!("max-age={max_age}; includeSubDomains"))?,
            ));
        }
        let csp_template = match &options.csp_policy {
            Some(policy) => policy.clone(),
            None => default_csp(options.frame),
        };
        if options.csp != CspMode::Off {
            HeaderValue::from_str(&csp_template.replace("{nonce}", "x"))
                .map_err(|_| anyhow::anyhow!("política de CSP inválida"))?;
        }
        Ok(Self {
            fixed,
            csp: options.csp,
            csp_template,
        })
    }

    /// Sem CSP (dev: o Vite injeta scripts e fala por WebSocket com outra porta).
    pub(crate) fn without_csp(mut self) -> Self {
        self.csp = CspMode::Off;
        self
    }

    /// Acrescenta os headers fixos que a resposta ainda não tem.
    pub(crate) fn apply(&self, headers: &mut HeaderMap) {
        for (name, value) in &self.fixed {
            if !headers.contains_key(name) {
                headers.insert(name.clone(), value.clone());
            }
        }
    }

    /// Um nonce novo e o header de CSP que o autoriza; `None` sem CSP.
    pub(crate) fn csp(&self) -> Option<(String, (String, String))> {
        let nonce = oxact_security::nonce();
        let header = self.csp_for(&nonce)?;
        Some((nonce, header))
    }

    /// O header de CSP para um nonce já usado (páginas pré-renderizadas).
    pub(crate) fn csp_for(&self, nonce: &str) -> Option<(String, String)> {
        let name = match self.csp {
            CspMode::Off => return None,
            CspMode::ReportOnly => CSP_REPORT_ONLY,
            CspMode::Strict => CSP,
        };
        let value = self.csp_template.replace("{nonce}", nonce);
        Some((name.as_str().to_owned(), value))
    }
}

/// Política padrão: só scripts do próprio site ou com o nonce da resposta
/// (os inline do React e da hidratação recebem o nonce). Estilos, imagens,
/// fontes e `fetch` ficam livres; a política própria pode restringi-los.
fn default_csp(frame: FrameOptions) -> String {
    let mut policy =
        String::from("script-src 'self' 'nonce-{nonce}'; object-src 'none'; base-uri 'self'");
    match frame {
        FrameOptions::Deny => policy.push_str("; frame-ancestors 'none'"),
        FrameOptions::SameOrigin => policy.push_str("; frame-ancestors 'self'"),
        FrameOptions::Off => {}
    }
    policy
}

/// `300/60`: 300 requisições a cada 60 segundos.
pub fn parse_quota(value: &str) -> Result<Quota, String> {
    let invalid =
        || format!("rate limit inválido: {value:?} (use <máximo>/<segundos>, ex.: 300/60)");
    let (max, per) = value.split_once('/').ok_or_else(invalid)?;
    let max = max.trim().parse::<u32>().map_err(|_| invalid())?;
    let per_seconds = per.trim().parse::<u32>().map_err(|_| invalid())?;
    if max == 0 || per_seconds == 0 {
        return Err(invalid());
    }
    Ok(Quota { max, per_seconds })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    fn xff(values: &[&str]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for v in values {
            headers.append("x-forwarded-for", HeaderValue::from_str(v).unwrap());
        }
        headers
    }

    #[test]
    fn cidr_parse_and_contains() {
        let net: Cidr = "10.0.0.0/8".parse().unwrap();
        assert!(net.contains(ip("10.9.8.7")));
        assert!(!net.contains(ip("11.0.0.1")));
        assert!(net.contains(ip("::ffff:10.1.1.1")), "IPv4 mapeado em IPv6");
        let one: Cidr = "192.168.1.5".parse().unwrap();
        assert!(one.contains(ip("192.168.1.5")) && !one.contains(ip("192.168.1.6")));
        let all: Cidr = "0.0.0.0/0".parse().unwrap();
        assert!(all.contains(ip("8.8.8.8")));
        let v6: Cidr = "2001:db8::/32".parse().unwrap();
        assert!(v6.contains(ip("2001:db8:1::1")) && !v6.contains(ip("2001:db9::1")));
        assert!("10.0.0.0/33".parse::<Cidr>().is_err());
        assert!("x/8".parse::<Cidr>().is_err());
    }

    #[test]
    fn xff_is_read_right_to_left_up_to_first_untrusted() {
        let trusted: Vec<Cidr> = vec!["10.0.0.0/8".parse().unwrap()];
        let proxy = ip("10.0.0.2");
        // O cliente forjou "6.6.6.6"; o proxy acrescentou o IP real dele.
        let headers = xff(&["6.6.6.6, 203.0.113.7"]);
        assert_eq!(client_ip(proxy, &headers, &trusted), ip("203.0.113.7"));
        // Dois proxies internos na frente.
        let headers = xff(&["6.6.6.6, 203.0.113.7, 10.0.0.9"]);
        assert_eq!(client_ip(proxy, &headers, &trusted), ip("203.0.113.7"));
        // Headers repetidos contam como uma lista.
        let headers = xff(&["6.6.6.6", "203.0.113.7:4444"]);
        assert_eq!(client_ip(proxy, &headers, &trusted), ip("203.0.113.7"));
        // Sem XFF: o próprio proxy.
        assert_eq!(client_ip(proxy, &HeaderMap::new(), &trusted), proxy);
        // Lixo no meio: para antes dele.
        let headers = xff(&["6.6.6.6, lixo, 10.0.0.9"]);
        assert_eq!(client_ip(proxy, &headers, &trusted), ip("10.0.0.9"));
        // IPv6 entre colchetes.
        let headers = xff(&["[2001:db8::1]:80"]);
        assert_eq!(client_ip(proxy, &headers, &trusted), ip("2001:db8::1"));
    }

    #[test]
    fn xff_is_ignored_without_trusted_proxies_or_from_untrusted_peer() {
        let headers = xff(&["203.0.113.7"]);
        let peer = ip("198.51.100.1");
        assert_eq!(client_ip(peer, &headers, &[]), peer);
        let trusted: Vec<Cidr> = vec!["10.0.0.0/8".parse().unwrap()];
        assert_eq!(
            client_ip(peer, &headers, &trusted),
            peer,
            "não veio do proxy"
        );
    }

    #[test]
    fn quota_and_modes() {
        assert_eq!(
            parse_quota("300/60"),
            Ok(Quota {
                max: 300,
                per_seconds: 60
            })
        );
        assert!(parse_quota("0/60").is_err() && parse_quota("300").is_err());
        assert_eq!("report-only".parse(), Ok(CspMode::ReportOnly));
        assert_eq!("deny".parse(), Ok(FrameOptions::Deny));
    }

    #[test]
    fn csp_nonce_changes_and_matches_header() {
        let headers = PreparedHeaders::new(&SecurityHeaders::default()).unwrap();
        let (nonce, (name, value)) = headers.csp().unwrap();
        assert_eq!(name, "content-security-policy");
        assert!(value.contains(&format!("'nonce-{nonce}'")));
        assert!(value.contains("frame-ancestors 'self'"));
        assert_ne!(headers.csp().unwrap().0, nonce);
        assert!(headers.without_csp().csp().is_none());

        let custom = PreparedHeaders::new(&SecurityHeaders {
            csp: CspMode::ReportOnly,
            csp_policy: Some("default-src 'self'; script-src 'nonce-{nonce}'".into()),
            ..SecurityHeaders::default()
        })
        .unwrap();
        let (nonce, (name, value)) = custom.csp().unwrap();
        assert_eq!(name, "content-security-policy-report-only");
        assert_eq!(
            value,
            format!("default-src 'self'; script-src 'nonce-{nonce}'")
        );
    }
}
