//! Cookies de resposta definidos pelo código JS (route handlers e proxy).
//!
//! O JS só descreve o cookie; o `Set-Cookie` é montado aqui, com as regras de
//! segurança: o cookie de sessão é intocável, nome e valor são validados (sem
//! injeção de atributos), `SameSite=Lax` e `HttpOnly` por padrão, `Secure`
//! como nos cookies de sessão, e os prefixos `__Secure-`/`__Host-` cumpridos.

use serde::Deserialize;

use crate::session::COOKIE_NAME;

/// Tamanho máximo de um `Set-Cookie` (os navegadores aceitam ~4 KiB).
const MAX_LEN: usize = 4096;

/// Cookie como o JS o descreve (`cookies().set(...)`).
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieSpec {
    pub name: String,
    #[serde(default)]
    pub value: String,
    pub path: Option<String>,
    pub domain: Option<String>,
    /// Segundos; `0` apaga.
    pub max_age: Option<f64>,
    /// Segundos Unix.
    pub expires: Option<i64>,
    pub http_only: Option<bool>,
    pub secure: Option<bool>,
    /// `lax`, `strict` ou `none`.
    pub same_site: Option<String>,
    pub partitioned: Option<bool>,
    /// `low`, `medium` ou `high`.
    pub priority: Option<String>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum CookieError {
    #[error("nome de cookie inválido: {0:?}")]
    InvalidName(String),
    #[error("o cookie {COOKIE_NAME} é da sessão do oxact e não pode ser definido pelo app")]
    Reserved,
    #[error("atributo inválido em {name}: {attribute}")]
    InvalidAttribute {
        name: String,
        attribute: &'static str,
    },
    #[error("cookie grande demais: {0}")]
    TooLarge(String),
}

fn is_token(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// `cookie-octet` da RFC 6265; o resto vai com `%XX` (como o `encodeURIComponent`).
fn encode_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let ok = matches!(byte, 0x21 | 0x23..=0x2B | 0x2D..=0x3A | 0x3C..=0x5B | 0x5D..=0x7E)
            && byte != b'%';
        if ok {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn valid_path(path: &str) -> bool {
    path.starts_with('/') && path.bytes().all(|b| (0x20..0x7F).contains(&b) && b != b';')
}

fn valid_domain(domain: &str) -> bool {
    let domain = domain.strip_prefix('.').unwrap_or(domain);
    !domain.is_empty()
        && domain.len() <= 253
        && domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
}

/// Data HTTP (`Sun, 06 Nov 1994 08:49:37 GMT`) a partir de segundos Unix.
pub fn http_date(unix: i64) -> String {
    const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let unix = unix.clamp(0, 253_402_300_799); // até 9999-12-31
    let days = unix.div_euclid(86_400);
    let secs = unix.rem_euclid(86_400);
    // Algoritmo de Howard Hinnant (civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{}, {:02} {} {} {:02}:{:02}:{:02} GMT",
        DAYS[days.rem_euclid(7) as usize],
        day,
        MONTHS[(month - 1) as usize],
        year,
        secs / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

/// Monta o `Set-Cookie`. `secure_default` é o mesmo dos cookies de sessão
/// (ligado em produção, desligado no `oxact dev`).
pub fn build(spec: &CookieSpec, secure_default: bool) -> Result<String, CookieError> {
    let name = spec.name.as_str();
    if !is_token(name) || name.len() > 256 {
        return Err(CookieError::InvalidName(name.to_owned()));
    }
    if name.eq_ignore_ascii_case(COOKIE_NAME) {
        return Err(CookieError::Reserved);
    }
    let invalid = |attribute| CookieError::InvalidAttribute {
        name: name.to_owned(),
        attribute,
    };
    let host_prefix = name.starts_with("__Host-");
    let same_site = match spec
        .same_site
        .as_deref()
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        None | Some("lax") => "Lax",
        Some("strict") => "Strict",
        Some("none") => "None",
        Some(_) => return Err(invalid("sameSite")),
    };
    // `SameSite=None`, `Partitioned` e os prefixos só valem com `Secure`.
    let secure = spec.secure.unwrap_or(secure_default)
        || same_site == "None"
        || spec.partitioned == Some(true)
        || host_prefix
        || name.starts_with("__Secure-");

    let mut out = format!("{name}={}", encode_value(&spec.value));
    let path = match spec.path.as_deref() {
        Some(path) if !valid_path(path) => return Err(invalid("path")),
        Some(path) if host_prefix && path != "/" => return Err(invalid("path")),
        Some(path) => path,
        None => "/",
    };
    out.push_str("; Path=");
    out.push_str(path);
    if let Some(domain) = spec.domain.as_deref() {
        if host_prefix || !valid_domain(domain) {
            return Err(invalid("domain"));
        }
        out.push_str("; Domain=");
        out.push_str(domain);
    }
    if let Some(max_age) = spec.max_age {
        if !max_age.is_finite() {
            return Err(invalid("maxAge"));
        }
        out.push_str(&format!("; Max-Age={}", max_age.max(0.0).trunc() as i64));
    }
    if let Some(expires) = spec.expires {
        out.push_str("; Expires=");
        out.push_str(&http_date(expires));
    }
    if spec.http_only.unwrap_or(true) {
        out.push_str("; HttpOnly");
    }
    if secure {
        out.push_str("; Secure");
    }
    out.push_str("; SameSite=");
    out.push_str(same_site);
    if spec.partitioned == Some(true) {
        out.push_str("; Partitioned");
    }
    match spec
        .priority
        .as_deref()
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        None => {}
        Some("low") => out.push_str("; Priority=Low"),
        Some("medium") => out.push_str("; Priority=Medium"),
        Some("high") => out.push_str("; Priority=High"),
        Some(_) => return Err(invalid("priority")),
    }
    if out.len() > MAX_LEN {
        return Err(CookieError::TooLarge(name.to_owned()));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(name: &str, value: &str) -> CookieSpec {
        CookieSpec {
            name: name.into(),
            value: value.into(),
            ..CookieSpec::default()
        }
    }

    #[test]
    fn safe_defaults() {
        assert_eq!(
            build(&spec("tema", "escuro"), true).unwrap(),
            "tema=escuro; Path=/; HttpOnly; Secure; SameSite=Lax"
        );
        assert_eq!(
            build(&spec("tema", "escuro"), false).unwrap(),
            "tema=escuro; Path=/; HttpOnly; SameSite=Lax"
        );
    }

    #[test]
    fn values_cannot_inject_attributes() {
        let cookie = build(&spec("a", "x; Domain=evil.com\r\nSet-Cookie: b=1"), false).unwrap();
        assert!(cookie.starts_with("a=x%3B%20Domain=evil.com%0D%0ASet-Cookie:%20b=1; Path=/"));
        assert!(!cookie.contains('\r') && !cookie.contains('\n'));
    }

    #[test]
    fn rejects_bad_names_and_the_session_cookie() {
        assert_eq!(
            build(&spec("rr_session", "x"), true),
            Err(CookieError::Reserved)
        );
        assert_eq!(
            build(&spec("RR_SESSION", "x"), true),
            Err(CookieError::Reserved)
        );
        assert!(matches!(
            build(&spec("a b", "x"), true),
            Err(CookieError::InvalidName(_))
        ));
        assert!(matches!(
            build(&spec("a;b", "x"), true),
            Err(CookieError::InvalidName(_))
        ));
        assert!(matches!(
            build(&spec("", "x"), true),
            Err(CookieError::InvalidName(_))
        ));
    }

    #[test]
    fn attributes() {
        let cookie = build(
            &CookieSpec {
                path: Some("/conta".into()),
                domain: Some("exemplo.com".into()),
                max_age: Some(3600.7),
                expires: Some(784_111_777),
                http_only: Some(false),
                same_site: Some("none".into()),
                priority: Some("high".into()),
                ..spec("prefs", "1")
            },
            false,
        )
        .unwrap();
        assert_eq!(
            cookie,
            "prefs=1; Path=/conta; Domain=exemplo.com; Max-Age=3600; \
             Expires=Sun, 06 Nov 1994 08:49:37 GMT; Secure; SameSite=None; Priority=High"
        );
        let bad_path = CookieSpec {
            path: Some("/a; Domain=x".into()),
            ..spec("a", "1")
        };
        assert!(build(&bad_path, true).is_err());
        let bad_domain = CookieSpec {
            domain: Some("x.com; HttpOnly".into()),
            ..spec("a", "1")
        };
        assert!(build(&bad_domain, true).is_err());
        let host = CookieSpec {
            domain: Some("x.com".into()),
            ..spec("__Host-a", "1")
        };
        assert!(build(&host, true).is_err());
        assert!(
            build(&spec("__Host-a", "1"), false)
                .unwrap()
                .contains("; Secure")
        );
    }

    #[test]
    fn deletes_with_max_age_zero() {
        let cookie = build(
            &CookieSpec {
                max_age: Some(0.0),
                ..spec("tema", "")
            },
            true,
        )
        .unwrap();
        assert_eq!(
            cookie,
            "tema=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"
        );
    }

    #[test]
    fn http_dates() {
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(http_date(951_782_400), "Tue, 29 Feb 2000 00:00:00 GMT");
        assert_eq!(http_date(1_795_000_000), "Wed, 18 Nov 2026 11:06:40 GMT");
    }
}
