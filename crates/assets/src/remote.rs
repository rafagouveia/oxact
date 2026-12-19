//! Imagens externas: só de `remotePatterns`, só para hosts da allowlist de rede
//! (`--allow-net`, a mesma do `fetch` do servidor), nunca para IP local ou
//! privado, no máximo 3 redirects (cada um conferido de novo), com teto de
//! bytes e timeout.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use bytes::{Bytes, BytesMut};

use crate::config::RemotePattern;

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REDIRECTS: usize = 3;

#[derive(Debug)]
pub struct Fetched {
    pub bytes: Bytes,
    /// `max-age` do `Cache-Control` da origem.
    pub max_age: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum FetchError {
    /// A URL não casa com `remotePatterns`.
    NotAllowed,
    /// O host não está na allowlist de rede (`--allow-net`).
    NotInAllowNet(String),
    /// IP local ou privado.
    PrivateAddress,
    TooLarge,
    Upstream(u16),
    Network(String),
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotAllowed => f.write_str("URL externa fora de images.remotePatterns"),
            Self::NotInAllowNet(host) => write!(
                f,
                "{host} não está na allowlist de rede (use --allow-net ou OXACT_ALLOW_NET)"
            ),
            Self::PrivateAddress => f.write_str("host resolve para IP local ou privado"),
            Self::TooLarge => f.write_str("imagem externa grande demais"),
            Self::Upstream(status) => write!(f, "a origem respondeu {status}"),
            Self::Network(e) => write!(f, "falha ao buscar a imagem: {e}"),
        }
    }
}

/// Regras de quem pode ser buscado.
#[derive(Debug, Clone)]
pub struct Policy {
    pub patterns: Vec<RemotePattern>,
    pub allow_net: Vec<String>,
    pub allow_local_ip: bool,
}

impl Policy {
    pub fn check(&self, url: &url::Url) -> Result<(), FetchError> {
        if !self.patterns.iter().any(|p| p.matches(url)) {
            return Err(FetchError::NotAllowed);
        }
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        let port = url.port_or_known_default().unwrap_or(443);
        if !allow_net_matches(&self.allow_net, &host, port) {
            return Err(FetchError::NotInAllowNet(host));
        }
        // IP literal não passa pelo resolvedor: confere aqui.
        if !self.allow_local_ip
            && let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>()
            && !is_public(ip)
        {
            return Err(FetchError::PrivateAddress);
        }
        Ok(())
    }
}

/// Mesmo formato do `--allow-net`: `*`, `host`, `host:porta`, `*.dominio`.
pub fn allow_net_matches(allow_net: &[String], host: &str, port: u16) -> bool {
    allow_net.iter().any(|entry| {
        let entry = entry.trim().to_ascii_lowercase();
        if entry == "*" {
            return true;
        }
        let (name, entry_port) = match entry.rsplit_once(':') {
            Some((name, p)) if !name.ends_with(']') || entry.starts_with('[') => {
                match p.parse::<u16>() {
                    Ok(p) => (name.to_owned(), Some(p)),
                    Err(_) => (entry.clone(), None),
                }
            }
            _ => (entry.clone(), None),
        };
        if entry_port.is_some_and(|p| p != port) {
            return false;
        }
        match name.strip_prefix("*.") {
            Some(suffix) => host.ends_with(&format!(".{suffix}")),
            None => name.trim_matches(['[', ']']) == host.trim_matches(['[', ']']),
        }
    })
}

pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                || a == 0
                || (a == 100 && (64..128).contains(&b))
                || (a == 198 && (18..20).contains(&b)))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let first = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80)
        }
    }
}

/// Resolve o DNS e descarta IPs locais: um host público que passa a apontar
/// para a rede interna (DNS rebinding) também é barrado, inclusive no redirect.
struct PublicResolver;

impl reqwest::dns::Resolve for PublicResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|addr| is_public(addr.ip()))
                .collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::other(
                    "host resolve só para IP local ou privado",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

pub struct Fetcher {
    client: reqwest::Client,
    policy: Arc<Policy>,
}

impl Fetcher {
    pub fn new(policy: Policy) -> Self {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let policy = Arc::new(policy);
        let redirects = Arc::clone(&policy);
        let mut builder = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .connect_timeout(TIMEOUT)
            .user_agent("oxact-image-optimizer")
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() >= MAX_REDIRECTS {
                    attempt.error("redirects demais")
                } else if redirects.check(attempt.url()).is_ok() {
                    attempt.follow()
                } else {
                    attempt.error("redirect para URL não permitida")
                }
            }));
        if !policy.allow_local_ip {
            builder = builder.dns_resolver(Arc::new(PublicResolver));
        }
        let client = builder.build().unwrap_or_else(|_| reqwest::Client::new());
        Self { client, policy }
    }

    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    pub async fn fetch(&self, url: &url::Url, max_bytes: u64) -> Result<Fetched, FetchError> {
        self.policy.check(url)?;
        let mut response = self
            .client
            .get(url.clone())
            .header("accept", "image/*")
            .send()
            .await
            .map_err(|e| FetchError::Network(error_chain(&e)))?;
        if !response.status().is_success() {
            return Err(FetchError::Upstream(response.status().as_u16()));
        }
        if response.content_length().is_some_and(|len| len > max_bytes) {
            return Err(FetchError::TooLarge);
        }
        let max_age = response
            .headers()
            .get(http::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_max_age);
        let mut body = BytesMut::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| FetchError::Network(error_chain(&e)))?
        {
            if (body.len() + chunk.len()) as u64 > max_bytes {
                return Err(FetchError::TooLarge);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Fetched {
            bytes: body.freeze(),
            max_age,
        })
    }
}

fn error_chain(error: &dyn std::error::Error) -> String {
    let mut message = error.to_string();
    let mut source = error.source();
    while let Some(inner) = source {
        message.push_str(": ");
        message.push_str(&inner.to_string());
        source = inner.source();
    }
    message
}

fn parse_max_age(value: &str) -> Option<u64> {
    value.split(',').find_map(|part| {
        let part = part.trim();
        part.strip_prefix("s-maxage=")
            .or_else(|| part.strip_prefix("max-age="))
            .and_then(|v| v.trim_matches('"').parse().ok())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_addresses() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.20.0.1",
            "192.168.0.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.0.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "2606:4700::1111"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn allow_net() {
        let list = |s: &[&str]| s.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(allow_net_matches(&list(&["*"]), "a.com", 443));
        assert!(allow_net_matches(&list(&["cdn.a.com"]), "cdn.a.com", 443));
        assert!(!allow_net_matches(
            &list(&["cdn.a.com:8443"]),
            "cdn.a.com",
            443
        ));
        assert!(allow_net_matches(&list(&["*.a.com"]), "img.a.com", 443));
        assert!(!allow_net_matches(&list(&["*.a.com"]), "a.com", 443));
        assert!(!allow_net_matches(&[], "a.com", 443));
    }

    #[test]
    fn policy_checks_pattern_allow_net_and_ip() {
        let policy = Policy {
            patterns: vec![
                RemotePattern {
                    hostname: "cdn.a.com".into(),
                    ..Default::default()
                },
                RemotePattern {
                    hostname: "127.0.0.1".into(),
                    protocol: Some("http".into()),
                    ..Default::default()
                },
            ],
            allow_net: vec!["cdn.a.com".into(), "127.0.0.1".into()],
            allow_local_ip: false,
        };
        let url = |s: &str| url::Url::parse(s).unwrap();
        assert_eq!(policy.check(&url("https://cdn.a.com/x.jpg")), Ok(()));
        assert_eq!(
            policy.check(&url("https://outro.com/x.jpg")),
            Err(FetchError::NotAllowed)
        );
        assert_eq!(
            policy.check(&url("http://127.0.0.1/x.jpg")),
            Err(FetchError::PrivateAddress)
        );
        let no_net = Policy {
            allow_net: vec![],
            ..policy.clone()
        };
        assert!(matches!(
            no_net.check(&url("https://cdn.a.com/x.jpg")),
            Err(FetchError::NotInAllowNet(_))
        ));
        assert_eq!(parse_max_age("public, max-age=600"), Some(600));
    }
}
