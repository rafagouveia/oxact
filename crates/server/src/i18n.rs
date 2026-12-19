//! i18n com parâmetro de raiz (`app/[lang]/...`), em Rust, antes do JS.
//!
//! A config (`i18n` no `oxact.config.ts`) diz os locales, o padrão, se o
//! padrão leva prefixo e os domínios. Para cada caminho de página:
//!
//! - com um locale no prefixo (`/en/sobre`): segue (o padrão sem prefixo
//!   redireciona para a forma canônica, `/sobre`);
//! - sem locale, numa rota de `[lang]`: o locale vem do domínio, do cookie de
//!   preferência ou do `Accept-Language` (nessa ordem) e a resposta é um
//!   redirect para o prefixo, ou um rewrite interno quando é o locale que não
//!   leva prefixo;
//! - rotas fora de `[lang]` (route handlers, `sitemap.xml`, páginas soltas)
//!   não mudam.
//!
//! O caminho que sai daqui (sempre com o locale) é o que o proxy, as policies,
//! o ISR e o JS veem: cada locale é outra entrada do cache, e nenhum caminho
//! pula o proxy (o bug de bypass do Next com um locale só, CVE-2026-64642).

use anyhow::{Context, bail};
use axum::http::{HeaderMap, header};
use serde::Deserialize;

/// Header que o Rust põe com o locale da requisição (o do cliente é descartado).
pub(crate) const LOCALE_HEADER: &str = "x-oxact-locale";
/// Cookie de preferência padrão.
const DEFAULT_COOKIE: &str = "OXACT_LOCALE";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDomain {
    domain: String,
    default_locale: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RawI18n {
    locales: Vec<String>,
    default_locale: String,
    #[serde(default)]
    prefix_default: bool,
    locale_detection: Option<bool>,
    cookie: Option<String>,
    param: Option<String>,
    #[serde(default)]
    domains: Vec<RawDomain>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Domain {
    /// Sem porta, em minúsculas.
    host: String,
    default_locale: String,
}

/// A config de i18n já validada.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct I18n {
    pub(crate) locales: Vec<String>,
    pub(crate) default_locale: String,
    pub(crate) prefix_default: bool,
    detection: bool,
    cookie: String,
    /// Nome do parâmetro de raiz (`lang`).
    pub(crate) param: String,
    domains: Vec<Domain>,
}

/// O que fazer com o caminho.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// Segue como está (já tem locale, ou é uma rota fora de `[lang]`).
    Pass,
    /// Redirect (307) para o caminho com o locale (ou sem o prefixo do padrão).
    Redirect(String),
    /// Rewrite interno: o caminho que o app vê (com o locale).
    Rewrite(String),
}

fn valid_locale(locale: &str) -> bool {
    !locale.is_empty()
        && locale.len() <= 35
        && locale
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

impl I18n {
    pub(crate) fn compile(raw: RawI18n) -> anyhow::Result<Self> {
        if raw.locales.is_empty() {
            bail!("i18n.locales vazio");
        }
        for locale in &raw.locales {
            if !valid_locale(locale) {
                bail!(
                    "i18n.locales: {locale:?} inválido (use letras, números e hífen, ex.: pt-BR)"
                );
            }
        }
        let mut seen = std::collections::HashSet::new();
        if let Some(repeated) = raw.locales.iter().find(|l| !seen.insert(l.as_str())) {
            bail!("i18n.locales: {repeated:?} repetido");
        }
        if !raw.locales.contains(&raw.default_locale) {
            bail!(
                "i18n.defaultLocale {:?} não está em i18n.locales",
                raw.default_locale
            );
        }
        let param = raw.param.unwrap_or_else(|| "lang".to_owned());
        let domains = raw
            .domains
            .into_iter()
            .map(|d| {
                if !raw.locales.contains(&d.default_locale) {
                    bail!(
                        "i18n.domains: {:?} usa o locale {:?}, que não está em i18n.locales",
                        d.domain,
                        d.default_locale
                    );
                }
                let host = d.domain.to_ascii_lowercase();
                if host.is_empty() || host.contains(['/', ':', ' ']) {
                    bail!(
                        "i18n.domains: {:?} inválido (só o host, sem porta)",
                        d.domain
                    );
                }
                Ok(Domain {
                    host,
                    default_locale: d.default_locale,
                })
            })
            .collect::<anyhow::Result<_>>()?;
        let cookie = raw.cookie.unwrap_or_else(|| DEFAULT_COOKIE.to_owned());
        if cookie.is_empty()
            || !cookie
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            bail!("i18n.cookie: {cookie:?} inválido");
        }
        Ok(Self {
            locales: raw.locales,
            default_locale: raw.default_locale,
            prefix_default: raw.prefix_default,
            detection: raw.locale_detection.unwrap_or(true),
            cookie,
            param,
            domains,
        })
    }

    pub(crate) fn from_value(value: serde_json::Value) -> anyhow::Result<Self> {
        let raw: RawI18n = serde_json::from_value(value).context("i18n")?;
        Self::compile(raw)
    }

    /// O locale do prefixo do caminho.
    pub(crate) fn locale_of<'a>(&self, path: &'a str) -> Option<&'a str> {
        let first = path.trim_start_matches('/').split('/').next()?;
        self.locales.iter().any(|l| l == first).then_some(first)
    }

    /// O domínio do host da requisição, se for um dos configurados.
    fn domain(&self, headers: &HeaderMap) -> Option<&Domain> {
        let host = headers.get(header::HOST)?.to_str().ok()?;
        let host = host.rsplit_once(':').map_or(host, |(h, port)| {
            if port.bytes().all(|b| b.is_ascii_digit()) {
                h
            } else {
                host
            }
        });
        self.domains
            .iter()
            .find(|d| d.host.eq_ignore_ascii_case(host))
    }

    /// Cookie de preferência > `Accept-Language` > padrão.
    #[cfg(test)]
    pub(crate) fn negotiate(&self, headers: &HeaderMap) -> &str {
        self.negotiate_with_source(headers).0
    }

    /// Como [`Self::negotiate`], com de onde veio o locale (para o span).
    fn negotiate_with_source(&self, headers: &HeaderMap) -> (&str, &'static str) {
        if let Some(locale) = self.cookie_locale(headers) {
            return (locale, "cookie");
        }
        if self.detection
            && let Some(locale) = headers
                .get(header::ACCEPT_LANGUAGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| self.accept_language(v))
        {
            return (locale, "accept-language");
        }
        (&self.default_locale, "default")
    }

    fn cookie_locale(&self, headers: &HeaderMap) -> Option<&str> {
        for value in headers.get_all(header::COOKIE) {
            let Ok(value) = value.to_str() else { continue };
            for pair in value.split(';') {
                let Some((name, value)) = pair.trim().split_once('=') else {
                    continue;
                };
                if name.trim() == self.cookie {
                    let value = value.trim().trim_matches('"');
                    if let Some(locale) =
                        self.locales.iter().find(|l| l.eq_ignore_ascii_case(value))
                    {
                        return Some(locale);
                    }
                }
            }
        }
        None
    }

    /// O melhor locale do `Accept-Language` (q-values, depois a língua base).
    fn accept_language(&self, header: &str) -> Option<&str> {
        let mut ranges: Vec<(f32, usize, &str)> = header
            .split(',')
            .enumerate()
            .filter_map(|(index, part)| {
                let mut pieces = part.split(';');
                let tag = pieces.next()?.trim();
                if tag.is_empty() || tag == "*" {
                    return None;
                }
                let mut q = 1.0f32;
                for param in pieces {
                    if let Some(value) = param.trim().strip_prefix("q=") {
                        q = value.trim().parse().unwrap_or(0.0);
                    }
                }
                (q > 0.0).then_some((q, index, tag))
            })
            .collect();
        // Maior q primeiro; empate, a ordem do header.
        ranges.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        for (_, _, tag) in &ranges {
            if let Some(locale) = self.locales.iter().find(|l| l.eq_ignore_ascii_case(tag)) {
                return Some(locale);
            }
            let base = tag.split('-').next().unwrap_or(tag);
            if let Some(locale) = self.locales.iter().find(|l| {
                l.eq_ignore_ascii_case(base)
                    || l.split('-')
                        .next()
                        .is_some_and(|lb| lb.eq_ignore_ascii_case(base))
            }) {
                return Some(locale);
            }
        }
        None
    }

    /// Decide o caminho de uma página. `localized`: a rota que o caminho casa
    /// (sem locale) é de `[lang]` (ou nenhuma casa).
    #[cfg(test)]
    pub(crate) fn route(
        &self,
        path: &str,
        query: Option<&str>,
        headers: &HeaderMap,
        localized: impl Fn(&str) -> bool,
    ) -> Outcome {
        self.decide(path, query, headers, localized).0
    }

    /// Como `route`, com de onde veio o locale: `path` (o prefixo), `plain`
    /// (rota fora de `[lang]`), `domain`, `cookie`, `accept-language` ou
    /// `default`. Vai para o span da requisição.
    pub(crate) fn decide(
        &self,
        path: &str,
        query: Option<&str>,
        headers: &HeaderMap,
        localized: impl Fn(&str) -> bool,
    ) -> (Outcome, &'static str) {
        if path.starts_with("/_oxact/") {
            return (Outcome::Pass, "plain");
        }
        let domain = self.domain(headers);
        let default = domain.map_or(self.default_locale.as_str(), |d| d.default_locale.as_str());
        // O locale que não leva prefixo neste host.
        let bare = if domain.is_some() || !self.prefix_default {
            Some(default)
        } else {
            None
        };
        let with_query = |path: String| match query.filter(|q| !q.is_empty()) {
            Some(q) => format!("{path}?{q}"),
            None => path,
        };
        if let Some(locale) = self.locale_of(path) {
            if bare == Some(locale) {
                // Forma canônica: o padrão sem prefixo.
                let rest = &path[1 + locale.len()..];
                let rest = if rest.is_empty() { "/" } else { rest };
                return (Outcome::Redirect(with_query(rest.to_owned())), "path");
            }
            return (Outcome::Pass, "path");
        }
        if !localized(path) {
            return (Outcome::Pass, "plain");
        }
        let (locale, source) = if domain.is_some() {
            (default, "domain")
        } else if self.prefix_default || path == "/" {
            // Sem prefixo para o padrão, só a raiz negocia (como o Next).
            self.negotiate_with_source(headers)
        } else {
            (default, "default")
        };
        let target = if path == "/" {
            format!("/{locale}")
        } else {
            format!("/{locale}{path}")
        };
        if bare == Some(locale) {
            (Outcome::Rewrite(with_query(target)), source)
        } else {
            (Outcome::Redirect(with_query(target)), source)
        }
    }
}

/// O redirect do i18n: depende do cookie e do `Accept-Language`, então nenhum
/// cache compartilhado o guarda.
pub(crate) fn redirect(location: &str) -> axum::response::Response {
    use axum::http::{HeaderValue, StatusCode};
    let mut response = axum::response::Response::new(axum::body::Body::empty());
    *response.status_mut() = StatusCode::TEMPORARY_REDIRECT;
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(location) {
        headers.insert(header::LOCATION, value);
    }
    headers.insert(
        header::VARY,
        HeaderValue::from_static("accept-language, cookie"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use serde_json::json;

    fn i18n(value: serde_json::Value) -> I18n {
        I18n::from_value(value).unwrap()
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, HeaderValue::from_str(value).unwrap());
        }
        map
    }

    const ALL: fn(&str) -> bool = |_| true;

    #[test]
    fn validates_the_config() {
        assert!(I18n::from_value(json!({ "locales": [], "defaultLocale": "pt" })).is_err());
        assert!(I18n::from_value(json!({ "locales": ["pt"], "defaultLocale": "en" })).is_err());
        assert!(I18n::from_value(json!({ "locales": ["p/t"], "defaultLocale": "p/t" })).is_err());
        assert!(
            I18n::from_value(json!({ "locales": ["pt", "pt"], "defaultLocale": "pt" })).is_err()
        );
        assert!(
            I18n::from_value(json!({ "locales": ["pt"], "defaultLocale": "pt", "domains": [{ "domain": "x.fr", "defaultLocale": "fr" }] }))
                .is_err()
        );
        let ok = i18n(json!({ "locales": ["pt-BR", "en"], "defaultLocale": "pt-BR" }));
        assert_eq!(ok.param, "lang");
        assert!(!ok.prefix_default);
    }

    #[test]
    fn negotiates_cookie_then_accept_language() {
        let config = i18n(json!({ "locales": ["pt-BR", "en", "es"], "defaultLocale": "en" }));
        assert_eq!(config.negotiate(&headers(&[])), "en");
        assert_eq!(
            config.negotiate(&headers(&[(
                "accept-language",
                "fr;q=0.9, es-MX;q=0.8, en;q=0.1"
            )])),
            "es"
        );
        assert_eq!(
            config.negotiate(&headers(&[("accept-language", "pt")])),
            "pt-BR"
        );
        assert_eq!(
            config.negotiate(&headers(&[("accept-language", "PT-br;q=1")])),
            "pt-BR"
        );
        assert_eq!(
            config.negotiate(&headers(&[("accept-language", "de, *")])),
            "en"
        );
        assert_eq!(
            config.negotiate(&headers(&[
                ("accept-language", "es"),
                ("cookie", "a=1; OXACT_LOCALE=pt-BR")
            ])),
            "pt-BR",
            "o cookie de preferência vence"
        );
        assert_eq!(
            config.negotiate(&headers(&[
                ("cookie", "OXACT_LOCALE=xx"),
                ("accept-language", "es")
            ])),
            "es",
            "cookie com locale desconhecido é ignorado"
        );
        let off = i18n(
            json!({ "locales": ["pt", "en"], "defaultLocale": "pt", "localeDetection": false }),
        );
        assert_eq!(off.negotiate(&headers(&[("accept-language", "en")])), "pt");
    }

    #[test]
    fn prefixed_default() {
        let config =
            i18n(json!({ "locales": ["pt", "en"], "defaultLocale": "pt", "prefixDefault": true }));
        let en = headers(&[("accept-language", "en-US")]);
        assert_eq!(
            config.route("/", None, &en, ALL),
            Outcome::Redirect("/en".into())
        );
        assert_eq!(
            config.route("/sobre", Some("a=1"), &headers(&[]), ALL),
            Outcome::Redirect("/pt/sobre?a=1".into())
        );
        assert_eq!(config.route("/pt/sobre", None, &en, ALL), Outcome::Pass);
        assert_eq!(config.route("/en", None, &en, ALL), Outcome::Pass);
        assert_eq!(config.route("/api/x", None, &en, |_| false), Outcome::Pass);
        assert_eq!(config.route("/_oxact/data", None, &en, ALL), Outcome::Pass);
    }

    #[test]
    fn unprefixed_default() {
        let config = i18n(json!({ "locales": ["pt", "en"], "defaultLocale": "pt" }));
        let en = headers(&[("accept-language", "en")]);
        // A raiz negocia; as outras páginas sem prefixo são do padrão.
        assert_eq!(
            config.route("/", None, &en, ALL),
            Outcome::Redirect("/en".into())
        );
        assert_eq!(
            config.route("/", None, &headers(&[]), ALL),
            Outcome::Rewrite("/pt".into())
        );
        assert_eq!(
            config.route("/sobre", None, &en, ALL),
            Outcome::Rewrite("/pt/sobre".into())
        );
        assert_eq!(
            config.route("/pt/sobre", Some("q=1"), &en, ALL),
            Outcome::Redirect("/sobre?q=1".into())
        );
        assert_eq!(
            config.route("/pt", None, &en, ALL),
            Outcome::Redirect("/".into())
        );
        assert_eq!(config.route("/en/sobre", None, &en, ALL), Outcome::Pass);
    }

    #[test]
    fn single_locale_never_skips_the_rewrite() {
        // CVE-2026-64642 (Next): com um locale só, o caminho sem prefixo pulava o
        // proxy. Aqui todo caminho de `[lang]` sai com o locale, e o proxy vê o
        // mesmo caminho interno nos dois casos.
        let config = i18n(json!({ "locales": ["pt"], "defaultLocale": "pt" }));
        let any = headers(&[("accept-language", "en")]);
        assert_eq!(
            config.route("/admin", None, &any, ALL),
            Outcome::Rewrite("/pt/admin".into())
        );
        assert_eq!(
            config.route("/pt/admin", None, &any, ALL),
            Outcome::Redirect("/admin".into())
        );
        assert_eq!(
            config.route("/", None, &any, ALL),
            Outcome::Rewrite("/pt".into())
        );
        let prefixed =
            i18n(json!({ "locales": ["pt"], "defaultLocale": "pt", "prefixDefault": true }));
        assert_eq!(
            prefixed.route("/admin", None, &any, ALL),
            Outcome::Redirect("/pt/admin".into())
        );
        assert_eq!(prefixed.route("/pt/admin", None, &any, ALL), Outcome::Pass);
    }

    #[test]
    fn domains() {
        let config = i18n(json!({
            "locales": ["en", "fr"],
            "defaultLocale": "en",
            "prefixDefault": true,
            "domains": [{ "domain": "Exemplo.FR", "defaultLocale": "fr" }]
        }));
        let fr = headers(&[("host", "exemplo.fr:8080"), ("accept-language", "en")]);
        assert_eq!(
            config.route("/sobre", None, &fr, ALL),
            Outcome::Rewrite("/fr/sobre".into())
        );
        assert_eq!(
            config.route("/fr/sobre", None, &fr, ALL),
            Outcome::Redirect("/sobre".into())
        );
        assert_eq!(config.route("/en/sobre", None, &fr, ALL), Outcome::Pass);
        let other = headers(&[("host", "exemplo.com"), ("accept-language", "fr")]);
        assert_eq!(
            config.route("/sobre", None, &other, ALL),
            Outcome::Redirect("/fr/sobre".into())
        );
    }
}
