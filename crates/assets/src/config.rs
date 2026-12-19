//! Configuração do otimizador de imagens.
//!
//! Vem do plugin do Vite (`oxact({ images })`, futuramente do campo
//! `images` do `oxact.config.ts`), gravada no build em
//! `dist/client/_oxact/img/config.json`. Em dev, o servidor pede ao Vite.

use serde::{Deserialize, Serialize};

/// Larguras padrão: as do Next 16 (`deviceSizes` + `imageSizes`, sem o 16).
pub const DEFAULT_SIZES: &[u32] = &[
    32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Avif,
    Webp,
    Jpeg,
    Png,
    Gif,
}

impl Format {
    pub fn content_type(self) -> &'static str {
        match self {
            Self::Avif => "image/avif",
            Self::Webp => "image/webp",
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Gif => "image/gif",
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Avif => "avif",
            Self::Webp => "webp",
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Gif => "gif",
        }
    }
}

/// Imagem externa permitida (como `images.remotePatterns` do Next).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemotePattern {
    /// `https` ou `http`. Vazio: só `https`.
    pub protocol: Option<String>,
    /// `cdn.exemplo.com`, `*.exemplo.com` (um nível) ou `**.exemplo.com`.
    pub hostname: String,
    /// Porta exata. Vazio: a padrão do protocolo.
    pub port: Option<String>,
    /// Glob do caminho: `/fotos/**`, `/a/*.jpg`. Vazio: qualquer caminho.
    pub pathname: Option<String>,
    /// Query exata (com `?`). Vazio: qualquer query.
    pub search: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImageConfig {
    /// Larguras permitidas em `w`, em ordem crescente.
    pub sizes: Vec<u32>,
    /// Qualidades permitidas em `q`.
    pub qualities: Vec<u8>,
    /// Formatos de saída, em ordem de preferência, conforme o `Accept`.
    pub formats: Vec<Format>,
    pub remote_patterns: Vec<RemotePattern>,
    /// Bytes máximos do arquivo de entrada (local ou externo).
    pub max_input_bytes: u64,
    /// Pixels decodificados no máximo (largura × altura): contra bomba de
    /// descompressão. O cabeçalho é lido antes de alocar qualquer pixel.
    pub max_pixels: u64,
    /// Segundos de cache de uma imagem externa, no mínimo.
    pub minimum_cache_ttl: u64,
    /// Libera hosts que resolvem para IP local ou privado (só para testes).
    pub dangerously_allow_local_ip: bool,
    /// Memória do cache de variantes geradas em runtime.
    pub cache_bytes: u64,
}

impl Default for ImageConfig {
    fn default() -> Self {
        Self {
            sizes: DEFAULT_SIZES.to_vec(),
            qualities: vec![75],
            formats: vec![Format::Avif, Format::Webp],
            remote_patterns: Vec::new(),
            max_input_bytes: 25 * 1024 * 1024,
            max_pixels: 50_000_000,
            minimum_cache_ttl: 4 * 60 * 60,
            dangerously_allow_local_ip: false,
            cache_bytes: 128 * 1024 * 1024,
        }
    }
}

impl ImageConfig {
    /// Corrige o que veio de fora: ordena, tira duplicatas e valores absurdos.
    pub fn normalized(mut self) -> Self {
        self.sizes.retain(|w| (1..=8192).contains(w));
        self.sizes.sort_unstable();
        self.sizes.dedup();
        if self.sizes.is_empty() {
            self.sizes = DEFAULT_SIZES.to_vec();
        }
        self.qualities.retain(|q| (1..=100).contains(q));
        self.qualities.sort_unstable();
        self.qualities.dedup();
        if self.qualities.is_empty() {
            self.qualities = vec![75];
        }
        self.formats
            .retain(|f| matches!(f, Format::Avif | Format::Webp));
        let mut seen = Vec::new();
        self.formats.retain(|f| {
            let new = !seen.contains(f);
            seen.push(*f);
            new
        });
        self
    }
}

impl RemotePattern {
    /// A URL casa com o padrão?
    pub fn matches(&self, url: &url::Url) -> bool {
        let protocol = self.protocol.as_deref().unwrap_or("https");
        if !url
            .scheme()
            .eq_ignore_ascii_case(protocol.trim_end_matches(':'))
        {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        if !host_matches(
            &self.hostname.to_ascii_lowercase(),
            &host.to_ascii_lowercase(),
        ) {
            return false;
        }
        let port = url.port().map(|p| p.to_string()).unwrap_or_default();
        if port != self.port.clone().unwrap_or_default() {
            return false;
        }
        if let Some(pattern) = self.pathname.as_deref().filter(|p| !p.is_empty())
            && !glob(pattern, url.path(), '/')
        {
            return false;
        }
        if let Some(search) = self.search.as_deref() {
            let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
            if query != search {
                return false;
            }
        }
        true
    }
}

fn host_matches(pattern: &str, host: &str) -> bool {
    if let Some(suffix) = pattern.strip_prefix("**.") {
        return host.ends_with(&format!(".{suffix}"));
    }
    glob(pattern, host, '.')
}

/// Glob simples: `*` casa um trecho sem `sep`; `**` casa qualquer coisa.
fn glob(pattern: &str, text: &str, sep: char) -> bool {
    fn go(p: &[u8], t: &[u8], sep: u8) -> bool {
        match p {
            [] => t.is_empty(),
            [b'*', b'*', rest @ ..] => (0..=t.len()).any(|i| go(rest, &t[i..], sep)),
            [b'*', rest @ ..] => {
                for i in 0..=t.len() {
                    if go(rest, &t[i..], sep) {
                        return true;
                    }
                    if i < t.len() && t[i] == sep {
                        return false;
                    }
                }
                false
            }
            [c, rest @ ..] => t.first() == Some(c) && go(rest, &t[1..], sep),
        }
    }
    go(pattern.as_bytes(), text.as_bytes(), sep as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pattern(hostname: &str, pathname: Option<&str>) -> RemotePattern {
        RemotePattern {
            hostname: hostname.into(),
            pathname: pathname.map(Into::into),
            ..Default::default()
        }
    }

    #[test]
    fn remote_patterns() {
        let url = |s: &str| url::Url::parse(s).unwrap();
        let p = pattern("cdn.exemplo.com", Some("/fotos/**"));
        assert!(p.matches(&url("https://cdn.exemplo.com/fotos/a/b.jpg")));
        assert!(
            !p.matches(&url("http://cdn.exemplo.com/fotos/a.jpg")),
            "só https"
        );
        assert!(!p.matches(&url("https://cdn.exemplo.com/outra/a.jpg")));
        assert!(!p.matches(&url("https://cdn.exemplo.com:8443/fotos/a.jpg")));
        assert!(!p.matches(&url("https://cdn.exemplo.com.mal.com/fotos/a.jpg")));

        let one = pattern("*.exemplo.com", None);
        assert!(one.matches(&url("https://img.exemplo.com/x.png")));
        assert!(!one.matches(&url("https://a.b.exemplo.com/x.png")));
        assert!(!one.matches(&url("https://exemplo.com/x.png")));
        let any = pattern("**.exemplo.com", None);
        assert!(any.matches(&url("https://a.b.exemplo.com/x.png")));

        let star = pattern("cdn.exemplo.com", Some("/a/*.jpg"));
        assert!(star.matches(&url("https://cdn.exemplo.com/a/x.jpg")));
        assert!(!star.matches(&url("https://cdn.exemplo.com/a/b/x.jpg")));
    }

    #[test]
    fn normalizes() {
        let config = ImageConfig {
            sizes: vec![1080, 0, 640, 640, 99999],
            qualities: vec![200, 50, 50],
            formats: vec![Format::Webp, Format::Jpeg, Format::Webp, Format::Avif],
            ..Default::default()
        }
        .normalized();
        assert_eq!(config.sizes, vec![640, 1080]);
        assert_eq!(config.qualities, vec![50]);
        assert_eq!(config.formats, vec![Format::Webp, Format::Avif]);
    }
}
