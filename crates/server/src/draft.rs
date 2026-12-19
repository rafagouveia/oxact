//! Draft mode no servidor: o cookie de preview (assinado aqui) desliga o ISR,
//! o SSG e o PPR da requisição, e o JS só fica sabendo pelo header
//! `x-oxact-draft`, que o Rust põe (o do cliente é descartado).
//!
//! Quem guarda algo em cache compartilhado (ISR, PPR, `<Cached>`, warm) deve
//! conferir [`is_draft`] antes: conteúdo em preview nunca entra no cache.

use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, HeaderValue, header};
use oxact_security::cookie::CookieSpec;
use oxact_security::draft;

use crate::App;

/// Header que o Rust põe quando o preview está ligado.
pub(crate) const DRAFT_HEADER: &str = "x-oxact-draft";

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

/// A requisição veio com um cookie de preview válido?
pub(crate) fn is_draft(app: &App, headers: &HeaderMap) -> bool {
    let draft = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(draft::cookie_value)
        .any(|token| app.security.draft.verify(token, now()));
    // No span da requisição (`oxact.draft = true`).
    if draft {
        crate::observe::record_draft();
    }
    draft
}

/// O cookie `rr_draft` pedido pelo JS (`draftMode().enable()/disable()`): o
/// valor nunca vem do JS. Qualquer valor liga (com um token novo); vazio ou
/// `maxAge <= 0` desliga.
pub(crate) fn cookie(app: &App, spec: &CookieSpec) -> Option<HeaderValue> {
    if spec.name != draft::COOKIE_NAME {
        return None;
    }
    let off = spec.value.is_empty() || spec.max_age.is_some_and(|age| age <= 0.0);
    let token = (!off).then(|| app.security.draft.issue(now()));
    HeaderValue::from_str(&draft::set_cookie(
        token.as_deref(),
        app.security.secure_cookies,
    ))
    .ok()
}

/// Acrescenta aos headers que o JS recebe (`nome\nvalor\n...`) os que o Rust
/// garante: o preview e o locale da URL.
pub(crate) fn trusted_headers(mut flat: String, draft: bool, locale: Option<&str>) -> String {
    let mut push = |name: &str, value: &str| {
        if !flat.is_empty() {
            flat.push('\n');
        }
        flat.push_str(name);
        flat.push('\n');
        flat.push_str(value);
    };
    if draft {
        push(DRAFT_HEADER, "1");
    }
    if let Some(locale) = locale {
        push(crate::i18n::LOCALE_HEADER, locale);
    }
    flat
}

/// A resposta de uma página em preview: nunca em cache (nem de CDN).
pub(crate) fn private_response(response: &mut axum::response::Response) {
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.remove("x-oxact-cache");
    headers.insert("x-oxact-draft", HeaderValue::from_static("1"));
}
