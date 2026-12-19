//! `oxact.config.ts` do lado do Rust (ADR-0015).
//!
//! O plugin do Vite avalia o arquivo no build e grava o resultado em
//! `dist/server/oxact.json` (no dev, serve o mesmo JSON). Aqui ele vira
//! regras compiladas: `redirects`, `rewrites` e `headers` são aplicados sem
//! rodar JS, com padrões no estilo do Next (`/blog/:slug`, `/docs/:path*`,
//! `/(.*)`).

use std::collections::HashMap;

use anyhow::{Context, bail};
use axum::http::HeaderMap;
use regex::Regex;

use crate::options::{Cidr, CspMode, ExplicitHttp, FrameOptions, HttpOptions};
use oxact_security::Quota;
use serde::Deserialize;

/// Um padrão de caminho compilado.
#[derive(Debug, Clone)]
pub(crate) struct Pattern {
    regex: Regex,
    /// Nome de cada grupo de captura, em ordem.
    names: Vec<String>,
}

/// Parâmetros capturados por um padrão (`slug` → `ola`).
pub(crate) type Captures = HashMap<String, String>;

impl Pattern {
    /// Compila um padrão do Next. Suporta:
    /// - `:nome` (um segmento), `:nome?` (opcional), `:nome*` (zero ou mais
    ///   segmentos), `:nome+` (um ou mais);
    /// - `:nome(regex)` e grupos sem nome `(regex)` (ex.: `/(.*)`);
    /// - o resto é literal. A barra final é opcional, como no Next.
    pub(crate) fn compile(source: &str) -> anyhow::Result<Self> {
        if !source.starts_with('/') {
            bail!("padrão {source:?}: precisa começar com /");
        }
        let chars: Vec<char> = source.chars().collect();
        let mut out = String::from("^");
        let mut names = Vec::new();
        let mut unnamed = 0usize;
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            // `/:nome` ou `/(regex)`: o parâmetro leva a barra junto, para
            // os modificadores `?` e `*` poderem sumir com ela.
            let slash = c == '/' && matches!(chars.get(i + 1), Some(':' | '('));
            let start = if slash { i + 1 } else { i };
            match chars.get(start) {
                Some(':') | Some('(') if slash || start == i => {
                    let mut j = start;
                    let name = if chars[j] == ':' {
                        j += 1;
                        let begin = j;
                        while j < chars.len()
                            && (chars[j].is_ascii_alphanumeric() || chars[j] == '_')
                        {
                            j += 1;
                        }
                        if j == begin {
                            bail!("padrão {source:?}: parâmetro sem nome na posição {start}");
                        }
                        chars[begin..j].iter().collect::<String>()
                    } else {
                        let name = unnamed.to_string();
                        unnamed += 1;
                        name
                    };
                    let mut inner = String::from("[^/]+?");
                    if chars.get(j) == Some(&'(') {
                        let mut depth = 0;
                        let begin = j + 1;
                        loop {
                            match chars.get(j) {
                                None => bail!("padrão {source:?}: parêntese sem fechar"),
                                Some('\\') => j += 1,
                                Some('(') => depth += 1,
                                Some(')') => {
                                    depth -= 1;
                                    if depth == 0 {
                                        break;
                                    }
                                }
                                _ => {}
                            }
                            j += 1;
                        }
                        inner = chars[begin..j].iter().collect();
                        if inner.is_empty() {
                            bail!("padrão {source:?}: grupo vazio");
                        }
                        j += 1;
                    }
                    let modifier = chars
                        .get(j)
                        .copied()
                        .filter(|m| matches!(m, '?' | '*' | '+'));
                    if modifier.is_some() {
                        j += 1;
                    }
                    let prefix = if slash { "/" } else { "" };
                    let repeated = format!("(?:{inner})(?:/(?:{inner}))*");
                    out.push_str(&match modifier {
                        None => format!("{prefix}({inner})"),
                        Some('?') => format!("(?:{prefix}({inner}))?"),
                        Some('*') => format!("(?:{prefix}({repeated}))?"),
                        _ => format!("{prefix}({repeated})"),
                    });
                    names.push(name);
                    i = j;
                    continue;
                }
                _ => {}
            }
            out.push_str(&regex::escape(&c.to_string()));
            i += 1;
        }
        if !out.ends_with('/') {
            out.push_str("/?");
        }
        out.push('$');
        let regex = Regex::new(&out).with_context(|| format!("padrão {source:?}"))?;
        Ok(Self { regex, names })
    }

    /// Casa o caminho inteiro (sem a query) e devolve os parâmetros.
    pub(crate) fn captures(&self, path: &str) -> Option<Captures> {
        let caps = self.regex.captures(path)?;
        let mut out = Captures::new();
        for (index, name) in self.names.iter().enumerate() {
            let value = caps.get(index + 1).map_or("", |m| m.as_str());
            out.insert(name.clone(), value.to_owned());
        }
        Some(out)
    }
}

/// Troca `:nome` (com `?`, `*` ou `+`) pelos valores capturados. Um parâmetro
/// vazio leva junto a barra que o antecede (`/docs/:path*` → `/docs`).
pub(crate) fn substitute(template: &str, captures: &Captures) -> String {
    let chars: Vec<char> = template.chars().collect();
    let mut out = String::with_capacity(template.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == ':'
            && chars
                .get(i + 1)
                .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
        {
            let mut j = i + 1;
            while j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_') {
                j += 1;
            }
            let name: String = chars[i + 1..j].iter().collect();
            if let Some(value) = captures.get(&name) {
                if matches!(chars.get(j), Some('?' | '*' | '+')) {
                    j += 1;
                }
                if value.is_empty() && out.ends_with('/') && out.len() > 1 {
                    out.pop();
                }
                out.push_str(value);
                i = j;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ConditionKind {
    Header,
    Cookie,
    Query,
    Host,
}

#[derive(Debug, Deserialize)]
struct RawCondition {
    #[serde(rename = "type")]
    kind: ConditionKind,
    key: Option<String>,
    value: Option<String>,
}

/// `has`/`missing` de uma regra.
#[derive(Debug, Clone)]
pub(crate) struct Condition {
    kind: ConditionKind,
    key: String,
    value: Option<Regex>,
}

impl Condition {
    fn compile(raw: RawCondition) -> anyhow::Result<Self> {
        let value = raw
            .value
            .map(|v| Regex::new(&format!("^(?:{v})$")).with_context(|| format!("valor {v:?}")))
            .transpose()?;
        let key = match raw.kind {
            ConditionKind::Host => String::new(),
            ConditionKind::Header => raw.key.context("falta key")?.to_ascii_lowercase(),
            _ => raw.key.context("falta key")?,
        };
        Ok(Self {
            kind: raw.kind,
            key,
            value,
        })
    }

    fn holds(&self, request: &RequestView<'_>) -> bool {
        let found: Option<String> = match self.kind {
            ConditionKind::Header => request
                .headers
                .get(self.key.as_str())
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned),
            ConditionKind::Cookie => request
                .headers
                .get(axum::http::header::COOKIE)
                .and_then(|v| v.to_str().ok())
                .and_then(|cookies| {
                    cookies.split(';').find_map(|pair| {
                        let (name, value) = pair.trim().split_once('=')?;
                        (name == self.key).then(|| value.to_owned())
                    })
                }),
            ConditionKind::Query => request.query.and_then(|query| {
                query.split('&').find_map(|pair| {
                    let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
                    (crate::edge::percent_decode(name).as_deref() == Some(self.key.as_str()))
                        .then(|| crate::edge::percent_decode(value).unwrap_or_default())
                })
            }),
            ConditionKind::Host => request
                .headers
                .get(axum::http::header::HOST)
                .and_then(|v| v.to_str().ok())
                .map(|host| {
                    host.rsplit_once(':')
                        .map_or(host, |(name, _)| name)
                        .to_owned()
                }),
        };
        match (found, &self.value) {
            (None, _) => false,
            (Some(_), None) => true,
            (Some(value), Some(regex)) => regex.is_match(&value),
        }
    }
}

/// O que as regras olham na requisição.
pub(crate) struct RequestView<'a> {
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub headers: &'a HeaderMap,
}

#[derive(Debug, Clone)]
pub(crate) struct Matcher {
    pattern: Pattern,
    has: Vec<Condition>,
    missing: Vec<Condition>,
}

impl Matcher {
    fn compile(
        source: &str,
        has: Option<Vec<RawCondition>>,
        missing: Option<Vec<RawCondition>>,
    ) -> anyhow::Result<Self> {
        let conditions = |list: Option<Vec<RawCondition>>| -> anyhow::Result<Vec<Condition>> {
            list.unwrap_or_default()
                .into_iter()
                .map(Condition::compile)
                .collect::<anyhow::Result<_>>()
                .with_context(|| format!("condição de {source:?}"))
        };
        Ok(Self {
            pattern: Pattern::compile(source)?,
            has: conditions(has)?,
            missing: conditions(missing)?,
        })
    }

    pub(crate) fn matches(&self, request: &RequestView<'_>) -> Option<Captures> {
        let captures = self.pattern.captures(request.path)?;
        if self.has.iter().all(|c| c.holds(request))
            && !self.missing.iter().any(|c| c.holds(request))
        {
            Some(captures)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Redirect {
    pub matcher: Matcher,
    pub destination: String,
    pub status: u16,
}

#[derive(Debug, Clone)]
pub(crate) struct Rewrite {
    pub matcher: Matcher,
    pub destination: String,
}

#[derive(Debug, Clone)]
pub(crate) struct HeaderRule {
    pub matcher: Matcher,
    pub headers: Vec<(axum::http::HeaderName, String)>,
}

/// Seção `server` da config: as opções HTTP (`HttpOptions` em `options.rs`),
/// campo a campo. [`AppConfig::server_overrides`] a traduz e
/// [`AppConfig::apply_server_options`] a aplica, abaixo das flags.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSection {
    /// `true`/`false` ou `{ enabled, minBytes, brotliQuality, gzipLevel, zstdLevel }`.
    pub compression: Option<CompressionSetting>,
    /// `"off"`, `"report-only"`, `"strict"` ou `{ mode, policy }`.
    pub csp: Option<CspSetting>,
    /// `"deny"`, `"sameorigin"` ou `"off"`.
    pub frame_options: Option<String>,
    /// Texto do `Referrer-Policy`, ou `false` para não enviar.
    pub referrer_policy: Option<TextOrOff>,
    /// `max-age` do HSTS em segundos, ou `false`.
    pub hsts: Option<NumberOrOff>,
    /// Rate limit geral por IP, ou `false`.
    pub rate_limit: Option<QuotaOrOff>,
    /// Outras chaves, guardadas para as fases seguintes.
    #[serde(flatten)]
    pub other: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum CompressionSetting {
    Enabled(bool),
    #[serde(rename_all = "camelCase")]
    Options {
        enabled: Option<bool>,
        min_bytes: Option<usize>,
        brotli_quality: Option<u32>,
        gzip_level: Option<u32>,
        zstd_level: Option<i32>,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum CspSetting {
    Mode(String),
    Options {
        mode: Option<String>,
        /// Política própria; `{nonce}` vira o nonce da resposta.
        policy: Option<String>,
    },
}

/// `false` desliga; um valor liga com ele.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum TextOrOff {
    Off(bool),
    Text(String),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum NumberOrOff {
    Off(bool),
    Number(u64),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum QuotaOrOff {
    Off(bool),
    Quota(Quota),
}

/// O que a config define para o `HttpOptions`. `None`: a config não fala do
/// campo (vale a flag ou o padrão); `Some(None)`: desligado na config.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ServerOverrides {
    /// CIDRs (`10.0.0.0/8`) ou IPs, já validados.
    pub trusted_proxies: Vec<String>,
    pub compression: Option<bool>,
    pub compression_min_bytes: Option<usize>,
    pub brotli_quality: Option<u32>,
    pub gzip_level: Option<u32>,
    pub zstd_level: Option<i32>,
    /// `off`, `report-only` ou `strict` (o `FromStr` de `CspMode`).
    pub csp: Option<String>,
    pub csp_policy: Option<String>,
    /// `deny`, `sameorigin` ou `off` (o `FromStr` de `FrameOptions`).
    pub frame_options: Option<String>,
    pub referrer_policy: Option<Option<String>>,
    pub hsts_max_age: Option<Option<u64>>,
    pub rate_limit: Option<Option<Quota>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRule {
    source: String,
    destination: Option<String>,
    #[serde(default)]
    permanent: bool,
    status_code: Option<u16>,
    has: Option<Vec<RawCondition>>,
    missing: Option<Vec<RawCondition>>,
    #[serde(default)]
    headers: Vec<RawHeader>,
}

#[derive(Debug, Deserialize)]
struct RawHeader {
    key: String,
    value: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRewrites {
    #[serde(default)]
    before_files: Vec<RawRule>,
    #[serde(default)]
    after_files: Vec<RawRule>,
    #[serde(default)]
    fallback: Vec<RawRule>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRouteHandlers {
    body_limit: Option<u64>,
    rate_limit: Option<Quota>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawConfig {
    #[serde(default)]
    redirects: Vec<RawRule>,
    #[serde(default)]
    rewrites: RawRewrites,
    #[serde(default)]
    headers: Vec<RawRule>,
    #[serde(default)]
    trusted_proxies: Vec<String>,
    #[serde(default)]
    allow_net: Vec<String>,
    trailing_slash: Option<bool>,
    #[serde(default)]
    route_handlers: RawRouteHandlers,
    #[serde(default)]
    images: serde_json::Value,
    #[serde(default)]
    server: ServerSection,
    #[serde(default)]
    cache: CacheSection,
    /// i18n (Fase 15): `null` ou ausente, sem i18n.
    #[serde(default)]
    i18n: Option<serde_json::Value>,
}

/// Seção `cache` da config: onde fica o cache compartilhado (`cache.set`,
/// tags e ISR). Flags e variáveis de ambiente vencem (`CacheOptions`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSection {
    /// `memory` (padrão), `redis` ou `disk`.
    pub store: Option<String>,
    /// Limite da memória (L1), em bytes.
    pub max_memory: Option<u64>,
    pub redis: Option<RedisSection>,
    pub disk: Option<DiskSection>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisSection {
    pub url: Option<String>,
    /// Prefixo das chaves e do canal (vários apps no mesmo Redis).
    pub prefix: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSection {
    pub dir: Option<String>,
    pub max_bytes: Option<u64>,
}

/// A config do app, já compilada.
#[derive(Debug, Clone, Default)]
pub struct AppConfig {
    pub(crate) redirects: Vec<Redirect>,
    pub(crate) before_files: Vec<Rewrite>,
    pub(crate) after_files: Vec<Rewrite>,
    pub(crate) fallback: Vec<Rewrite>,
    pub(crate) headers: Vec<HeaderRule>,
    pub(crate) trusted_proxies: Vec<Cidr>,
    trusted_proxies_raw: Vec<String>,
    /// Hosts extras para o `fetch` do servidor.
    pub allow_net: Vec<String>,
    pub(crate) trailing_slash: Option<bool>,
    pub(crate) route_body_limit: Option<usize>,
    pub(crate) route_rate_limit: Option<Quota>,
    /// Reservado para a Fase 12 (`remotePatterns`, `sizes`, `formats`).
    pub images: serde_json::Value,
    pub server: ServerSection,
    /// Locales, negociação e prefixo (`i18n.rs`).
    pub(crate) i18n: Option<crate::i18n::I18n>,
    pub cache: CacheSection,
}

/// Headers de resposta que a config não pode definir.
const DENIED_HEADERS: &[&str] = &[
    "connection",
    "content-length",
    "keep-alive",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

impl AppConfig {
    /// Lê e compila o JSON gerado pelo plugin.
    pub fn from_json(text: &str) -> anyhow::Result<Self> {
        let raw: RawConfig = serde_json::from_str(text).context("oxact.json inválido")?;
        let rewrite = |rule: RawRule, phase: &str| -> anyhow::Result<Rewrite> {
            let destination = rule.destination.context("rewrite sem destination")?;
            if !destination.starts_with('/') || destination.starts_with("//") {
                bail!(
                    "rewrites.{phase} {:?}: o destino precisa ser um caminho do app (rewrite externo não é suportado)",
                    rule.source
                );
            }
            Ok(Rewrite {
                matcher: Matcher::compile(&rule.source, rule.has, rule.missing)?,
                destination,
            })
        };
        let redirects = raw
            .redirects
            .into_iter()
            .map(|rule| {
                let status = match rule.status_code {
                    Some(code @ (301 | 302 | 303 | 307 | 308)) => code,
                    Some(code) => bail!("redirect {:?}: status {code} inválido", rule.source),
                    None if rule.permanent => 308,
                    None => 307,
                };
                Ok(Redirect {
                    destination: rule.destination.context("redirect sem destination")?,
                    matcher: Matcher::compile(&rule.source, rule.has, rule.missing)?,
                    status,
                })
            })
            .collect::<anyhow::Result<_>>()
            .context("redirects")?;
        let headers = raw
            .headers
            .into_iter()
            .map(|rule| {
                let headers = rule
                    .headers
                    .iter()
                    .map(|h| {
                        let name = axum::http::HeaderName::from_bytes(
                            h.key.to_ascii_lowercase().as_bytes(),
                        )
                        .with_context(|| format!("header inválido: {:?}", h.key))?;
                        if DENIED_HEADERS.contains(&name.as_str())
                            || name.as_str().starts_with("x-oxact-")
                        {
                            bail!("o header {:?} não pode vir da config", h.key);
                        }
                        if h.value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
                            bail!("valor inválido no header {:?}", h.key);
                        }
                        Ok((name, h.value.clone()))
                    })
                    .collect::<anyhow::Result<_>>()?;
                Ok(HeaderRule {
                    matcher: Matcher::compile(&rule.source, rule.has, rule.missing)?,
                    headers,
                })
            })
            .collect::<anyhow::Result<_>>()
            .context("headers")?;
        let trusted_proxies = raw
            .trusted_proxies
            .iter()
            .map(|cidr| cidr.parse::<Cidr>().map_err(anyhow::Error::msg))
            .collect::<anyhow::Result<_>>()
            .context("trustedProxies")?;
        Ok(Self {
            redirects,
            before_files: raw
                .rewrites
                .before_files
                .into_iter()
                .map(|r| rewrite(r, "beforeFiles"))
                .collect::<anyhow::Result<_>>()?,
            after_files: raw
                .rewrites
                .after_files
                .into_iter()
                .map(|r| rewrite(r, "afterFiles"))
                .collect::<anyhow::Result<_>>()?,
            fallback: raw
                .rewrites
                .fallback
                .into_iter()
                .map(|r| rewrite(r, "fallback"))
                .collect::<anyhow::Result<_>>()?,
            headers,
            trusted_proxies,
            trusted_proxies_raw: raw.trusted_proxies,
            allow_net: raw.allow_net,
            trailing_slash: raw.trailing_slash,
            route_body_limit: raw
                .route_handlers
                .body_limit
                .map(|n| usize::try_from(n).unwrap_or(usize::MAX)),
            route_rate_limit: raw.route_handlers.rate_limit,
            images: raw.images,
            server: raw.server,
            i18n: raw
                .i18n
                .filter(|v| !v.is_null())
                .map(crate::i18n::I18n::from_value)
                .transpose()?,
            cache: raw.cache,
        })
    }

    /// Existe alguma regra aplicada por requisição?
    pub(crate) fn has_rules(&self) -> bool {
        !self.redirects.is_empty()
            || !self.before_files.is_empty()
            || !self.after_files.is_empty()
            || !self.fallback.is_empty()
            || !self.headers.is_empty()
            || self.trailing_slash.is_some()
            || self.i18n.is_some()
    }

    /// Opções do servidor vindas da config. Mapeamento para o struct de
    /// opções da Fase 10: ligar aqui (o resto do código não lê `server`).
    pub fn server_overrides(&self) -> ServerOverrides {
        let server = &self.server;
        let mut out = ServerOverrides {
            trusted_proxies: self.trusted_proxies_raw.clone(),
            frame_options: server.frame_options.clone(),
            referrer_policy: server.referrer_policy.as_ref().map(|v| match v {
                TextOrOff::Text(text) => Some(text.clone()),
                TextOrOff::Off(_) => None,
            }),
            hsts_max_age: server.hsts.as_ref().map(|v| match v {
                NumberOrOff::Number(n) => Some(*n),
                NumberOrOff::Off(_) => None,
            }),
            rate_limit: server.rate_limit.as_ref().map(|v| match v {
                QuotaOrOff::Quota(q) => Some(*q),
                QuotaOrOff::Off(_) => None,
            }),
            ..ServerOverrides::default()
        };
        match &server.compression {
            Some(CompressionSetting::Enabled(enabled)) => out.compression = Some(*enabled),
            Some(CompressionSetting::Options {
                enabled,
                min_bytes,
                brotli_quality,
                gzip_level,
                zstd_level,
            }) => {
                out.compression = enabled.or(Some(true));
                out.compression_min_bytes = *min_bytes;
                out.brotli_quality = *brotli_quality;
                out.gzip_level = *gzip_level;
                out.zstd_level = *zstd_level;
            }
            None => {}
        }
        match &server.csp {
            Some(CspSetting::Mode(mode)) => out.csp = Some(mode.clone()),
            Some(CspSetting::Options { mode, policy }) => {
                out.csp = mode.clone();
                out.csp_policy = policy.clone();
            }
            None => {}
        }
        out
    }

    /// Preenche `http` com a seção `server` e o `trustedProxies` da config.
    ///
    /// Precedência, da mais forte para a mais fraca: flag de linha de comando
    /// ou variável de ambiente (`explicit`), `oxact.config.ts`, padrão.
    /// Os proxies confiáveis se somam: os da flag e os da config.
    pub fn apply_server_options(
        &self,
        http: &mut HttpOptions,
        explicit: &ExplicitHttp,
    ) -> anyhow::Result<()> {
        let o = self.server_overrides();
        for cidr in &self.trusted_proxies {
            if !http.trusted_proxies.contains(cidr) {
                http.trusted_proxies.push(*cidr);
            }
        }
        let compression = &mut http.compression;
        if let Some(v) = o.compression.filter(|_| !explicit.compression) {
            compression.enabled = v;
        }
        if let Some(v) = o
            .compression_min_bytes
            .filter(|_| !explicit.compression_min_bytes)
        {
            compression.min_bytes = v;
        }
        if let Some(v) = o.brotli_quality {
            compression.brotli_quality = v;
        }
        if let Some(v) = o.gzip_level {
            compression.gzip_level = v;
        }
        if let Some(v) = o.zstd_level {
            compression.zstd_level = v;
        }
        let headers = &mut http.headers;
        if let Some(v) = o.csp.as_deref().filter(|_| !explicit.csp) {
            headers.csp = v
                .parse::<CspMode>()
                .map_err(anyhow::Error::msg)
                .context("server.csp")?;
        }
        if let Some(v) = o.csp_policy.filter(|_| !explicit.csp_policy) {
            headers.csp_policy = Some(v);
        }
        if let Some(v) = o
            .frame_options
            .as_deref()
            .filter(|_| !explicit.frame_options)
        {
            headers.frame = v
                .parse::<FrameOptions>()
                .map_err(anyhow::Error::msg)
                .context("server.frameOptions")?;
        }
        if let Some(v) = o.referrer_policy {
            headers.referrer_policy = v;
        }
        if let Some(v) = o.hsts_max_age.filter(|_| !explicit.hsts) {
            headers.hsts_max_age = v;
        }
        if let Some(v) = o.rate_limit.filter(|_| !explicit.rate_limit) {
            http.rate_limit = v;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caps(pattern: &str, path: &str) -> Option<Vec<(String, String)>> {
        let mut list: Vec<_> = Pattern::compile(pattern)
            .unwrap()
            .captures(path)?
            .into_iter()
            .collect();
        list.sort();
        Some(list)
    }

    fn pair(name: &str, value: &str) -> (String, String) {
        (name.to_owned(), value.to_owned())
    }

    #[test]
    fn patterns_like_next() {
        assert_eq!(
            caps("/blog/:slug", "/blog/ola"),
            Some(vec![pair("slug", "ola")])
        );
        assert_eq!(
            caps("/blog/:slug", "/blog/ola/"),
            Some(vec![pair("slug", "ola")])
        );
        assert_eq!(caps("/blog/:slug", "/blog/a/b"), None);
        assert_eq!(caps("/blog/:slug", "/blog"), None);
        assert_eq!(caps("/docs/:path*", "/docs"), Some(vec![pair("path", "")]));
        assert_eq!(
            caps("/docs/:path*", "/docs/a/b"),
            Some(vec![pair("path", "a/b")])
        );
        assert_eq!(caps("/docs/:path+", "/docs"), None);
        assert_eq!(
            caps("/docs/:path+", "/docs/a/b"),
            Some(vec![pair("path", "a/b")])
        );
        assert_eq!(caps("/a/:x?", "/a"), Some(vec![pair("x", "")]));
        assert_eq!(caps("/a/:x?", "/a/1"), Some(vec![pair("x", "1")]));
        assert_eq!(
            caps("/post/:id(\\d+)", "/post/12"),
            Some(vec![pair("id", "12")])
        );
        assert_eq!(caps("/post/:id(\\d+)", "/post/abc"), None);
        assert_eq!(
            caps("/(.*)", "/qualquer/coisa"),
            Some(vec![pair("0", "qualquer/coisa")])
        );
        assert_eq!(
            caps("/arquivo.txt", "/arquivoXtxt"),
            None,
            "o ponto é literal"
        );
        assert_eq!(caps("/", "/"), Some(vec![]));
        assert!(Pattern::compile("sem-barra").is_err());
        assert!(Pattern::compile("/a/:").is_err());
        assert!(Pattern::compile("/a/(x").is_err());
    }

    #[test]
    fn destinations() {
        let mut captures = Captures::new();
        captures.insert("slug".into(), "ola".into());
        captures.insert("path".into(), String::new());
        assert_eq!(substitute("/novo/:slug", &captures), "/novo/ola");
        assert_eq!(substitute("/docs/:path*", &captures), "/docs");
        assert_eq!(substitute("/x?ref=:slug", &captures), "/x?ref=ola");
        assert_eq!(
            substitute("https://exemplo.com/:slug", &captures),
            "https://exemplo.com/ola"
        );
        assert_eq!(substitute("/:desconhecido", &captures), "/:desconhecido");
    }

    #[test]
    fn conditions() {
        let config = AppConfig::from_json(
            r#"{"redirects":[{"source":"/a","destination":"/b",
                "has":[{"type":"header","key":"X-Pais","value":"BR|PT"},{"type":"query","key":"v"}],
                "missing":[{"type":"cookie","key":"visto"}]}]}"#,
        )
        .unwrap();
        let rule = &config.redirects[0];
        let mut headers = HeaderMap::new();
        headers.insert("x-pais", "BR".parse().unwrap());
        let view = |headers: &HeaderMap, query: Option<&'static str>| {
            rule.matcher
                .matches(&RequestView {
                    path: "/a",
                    query,
                    headers,
                })
                .is_some()
        };
        assert!(view(&headers, Some("v=1")));
        assert!(!view(&headers, None), "falta a query");
        headers.insert("cookie", "x=1; visto=1".parse().unwrap());
        assert!(!view(&headers, Some("v=1")), "cookie em missing");
        let mut other = HeaderMap::new();
        other.insert("x-pais", "US".parse().unwrap());
        assert!(!view(&other, Some("v=1")));
        assert_eq!(rule.status, 307);
    }

    #[test]
    fn rejects_bad_config() {
        assert!(
            AppConfig::from_json(
                r#"{"rewrites":{"afterFiles":[{"source":"/a","destination":"https://x.com"}]}}"#
            )
            .is_err()
        );
        assert!(
            AppConfig::from_json(
                r#"{"headers":[{"source":"/a","headers":[{"key":"content-length","value":"1"}]}]}"#
            )
            .is_err()
        );
        assert!(
            AppConfig::from_json(
                r#"{"redirects":[{"source":"/a","destination":"/b","statusCode":200}]}"#
            )
            .is_err()
        );
        assert!(AppConfig::from_json(r#"{"trustedProxies":["10.0.0.0/40"]}"#).is_err());
        let empty = AppConfig::from_json("{}").unwrap();
        assert!(!empty.has_rules());
    }

    #[test]
    fn config_fills_http_options_below_the_flags() {
        let config = AppConfig::from_json(
            r#"{"trustedProxies":["10.0.0.0/8"],"server":{"csp":"report-only","hsts":600,
                "compression":{"minBytes":4096},"rateLimit":{"max":5,"perSeconds":1}}}"#,
        )
        .unwrap();
        let mut http = HttpOptions {
            trusted_proxies: vec!["192.168.0.1".parse().unwrap()],
            ..HttpOptions::default()
        };
        config
            .apply_server_options(&mut http, &ExplicitHttp::default())
            .unwrap();
        assert_eq!(http.headers.csp, CspMode::ReportOnly);
        assert_eq!(http.headers.hsts_max_age, Some(600));
        assert_eq!(http.compression.min_bytes, 4096);
        assert_eq!(
            http.rate_limit,
            Some(Quota {
                max: 5,
                per_seconds: 1
            })
        );
        assert_eq!(http.trusted_proxies.len(), 2, "os proxies se somam");

        // Flag ou variável de ambiente vence a config.
        let mut http = HttpOptions::default();
        let explicit = ExplicitHttp {
            csp: true,
            hsts: true,
            ..ExplicitHttp::default()
        };
        config.apply_server_options(&mut http, &explicit).unwrap();
        assert_eq!(http.headers.csp, CspMode::Strict);
        assert_eq!(http.headers.hsts_max_age, None);
        assert_eq!(http.compression.min_bytes, 4096);

        let bad = AppConfig::from_json(r#"{"server":{"csp":"qualquer"}}"#).unwrap();
        assert!(
            bad.apply_server_options(&mut HttpOptions::default(), &ExplicitHttp::default())
                .is_err()
        );
    }

    #[test]
    fn i18n_telemetry_and_cache_together() {
        // O mesmo oxact.json: i18n e cache aqui; telemetry no crate da
        // telemetria (lido no boot, antes do servidor).
        let json = r#"{
            "i18n": { "locales": ["pt", "en"], "defaultLocale": "pt", "prefixDefault": true },
            "telemetry": { "endpoint": "http://otel:4318", "serviceName": "loja", "sampleRate": 0.5 },
            "cache": { "store": "redis", "redis": { "url": "redis://r:6379", "prefix": "loja" } }
        }"#;
        let config = AppConfig::from_json(json).unwrap();
        let i18n = config.i18n.as_ref().expect("i18n");
        assert_eq!(i18n.locales, ["pt", "en"]);
        assert!(i18n.prefix_default);
        assert_eq!(config.cache.store.as_deref(), Some("redis"));
        assert_eq!(
            config
                .cache
                .redis
                .as_ref()
                .and_then(|r| r.prefix.as_deref()),
            Some("loja")
        );
        assert!(config.has_rules(), "i18n liga a borda");
        assert!(oxact_telemetry::Settings::from_config_json(json).is_some());
        // i18n inválido falha a config inteira (o build avisa antes).
        assert!(
            AppConfig::from_json(r#"{"i18n":{"locales":["pt"],"defaultLocale":"en"},"cache":{}}"#)
                .is_err()
        );
    }

    #[test]
    fn server_overrides_are_isolated() {
        let config = AppConfig::from_json(
            r#"{"trustedProxies":["10.0.0.0/8"],"server":{
                "compression":{"minBytes":2048,"brotliQuality":5},
                "csp":{"mode":"report-only","policy":"default-src 'self' 'nonce-{nonce}'"},
                "frameOptions":"deny","referrerPolicy":false,"hsts":31536000,
                "rateLimit":{"max":100,"perSeconds":60},"futuro":1}}"#,
        )
        .unwrap();
        let o = config.server_overrides();
        assert_eq!(o.trusted_proxies, vec!["10.0.0.0/8".to_owned()]);
        assert_eq!(o.compression, Some(true));
        assert_eq!(o.compression_min_bytes, Some(2048));
        assert_eq!(o.brotli_quality, Some(5));
        assert_eq!(o.csp.as_deref(), Some("report-only"));
        assert_eq!(
            o.csp_policy.as_deref(),
            Some("default-src 'self' 'nonce-{nonce}'")
        );
        assert_eq!(o.frame_options.as_deref(), Some("deny"));
        assert_eq!(o.referrer_policy, Some(None));
        assert_eq!(o.hsts_max_age, Some(Some(31_536_000)));
        assert_eq!(
            o.rate_limit,
            Some(Some(Quota {
                max: 100,
                per_seconds: 60
            }))
        );
        assert!(config.server.other.contains_key("futuro"));
        let off = AppConfig::from_json(
            r#"{"server":{"compression":false,"csp":"off","rateLimit":false}}"#,
        )
        .unwrap()
        .server_overrides();
        assert_eq!(
            (off.compression, off.csp.as_deref(), off.rate_limit),
            (Some(false), Some("off"), Some(None))
        );
        assert_eq!(
            AppConfig::default().server_overrides(),
            ServerOverrides::default()
        );
    }
}
