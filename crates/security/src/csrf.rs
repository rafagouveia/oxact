//! Proteção contra CSRF das actions.
//!
//! Duas barreiras independentes:
//! 1. header customizado `x-oxact-action`: navegadores não o enviam em
//!    requisições cross-site sem um preflight CORS (que nunca liberamos);
//! 2. origem: `Sec-Fetch-Site` precisa ser `same-origin`; sem ele, o `Origin`
//!    precisa bater com o `Host`.

pub const ACTION_HEADER: &str = "x-oxact-action";

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum CsrfError {
    #[error("header {ACTION_HEADER} ausente")]
    MissingActionHeader,
    #[error("requisição de outra origem")]
    CrossOrigin,
}

/// `get` devolve o valor de um header (nome em minúsculas).
pub fn check_csrf<'a>(get: impl Fn(&str) -> Option<&'a str>) -> Result<(), CsrfError> {
    if get(ACTION_HEADER) != Some("1") {
        return Err(CsrfError::MissingActionHeader);
    }
    check_same_origin(get)
}

/// Só a barreira de origem (route handlers com `csrf = true`): aceita
/// formulários e `fetch` da própria origem, sem exigir o header das actions.
pub fn check_same_origin<'a>(get: impl Fn(&str) -> Option<&'a str>) -> Result<(), CsrfError> {
    if let Some(site) = get("sec-fetch-site") {
        return if site == "same-origin" {
            Ok(())
        } else {
            Err(CsrfError::CrossOrigin)
        };
    }
    let (Some(origin), Some(host)) = (get("origin"), get("host")) else {
        return Err(CsrfError::CrossOrigin);
    };
    let origin_host = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .ok_or(CsrfError::CrossOrigin)?;
    if origin_host.eq_ignore_ascii_case(host) {
        Ok(())
    } else {
        Err(CsrfError::CrossOrigin)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(headers: &[(&'static str, &'static str)]) -> Result<(), CsrfError> {
        check_csrf(|name| headers.iter().find(|(n, _)| *n == name).map(|(_, v)| *v))
    }

    #[test]
    fn accepts_same_origin() {
        assert_eq!(
            check(&[(ACTION_HEADER, "1"), ("sec-fetch-site", "same-origin")]),
            Ok(())
        );
        assert_eq!(
            check(&[
                (ACTION_HEADER, "1"),
                ("origin", "http://app.com:3000"),
                ("host", "app.com:3000")
            ]),
            Ok(())
        );
    }

    #[test]
    fn same_origin_without_the_action_header() {
        let check = |headers: &[(&'static str, &'static str)]| {
            check_same_origin(|name| headers.iter().find(|(n, _)| *n == name).map(|(_, v)| *v))
        };
        assert_eq!(check(&[("sec-fetch-site", "same-origin")]), Ok(()));
        assert_eq!(
            check(&[("origin", "https://app.com"), ("host", "app.com")]),
            Ok(())
        );
        assert_eq!(
            check(&[("sec-fetch-site", "cross-site")]),
            Err(CsrfError::CrossOrigin)
        );
        assert_eq!(check(&[("host", "app.com")]), Err(CsrfError::CrossOrigin));
    }

    #[test]
    fn rejects_cross_site_and_missing_header() {
        assert_eq!(
            check(&[("sec-fetch-site", "same-origin")]),
            Err(CsrfError::MissingActionHeader)
        );
        assert_eq!(
            check(&[(ACTION_HEADER, "1"), ("sec-fetch-site", "cross-site")]),
            Err(CsrfError::CrossOrigin)
        );
        assert_eq!(
            check(&[(ACTION_HEADER, "1"), ("sec-fetch-site", "same-site")]),
            Err(CsrfError::CrossOrigin)
        );
        assert_eq!(
            check(&[
                (ACTION_HEADER, "1"),
                ("origin", "https://evil.com"),
                ("host", "app.com")
            ]),
            Err(CsrfError::CrossOrigin)
        );
        assert_eq!(
            check(&[(ACTION_HEADER, "1"), ("host", "app.com")]),
            Err(CsrfError::CrossOrigin)
        );
    }
}
