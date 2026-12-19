//! Sessão além do login: rotação de chave, renovação deslizante e revogação.
//!
//! - **Rotação**: `OXACT_SECRET` assina; `OXACT_PREVIOUS_SECRETS` só
//!   verifica. Um cookie assinado por uma chave antiga continua valendo e sai
//!   da resposta assinado de novo pela atual.
//! - **Renovação deslizante** (`--session-sliding`): passou da metade da vida,
//!   o cookie volta com o prazo inteiro.
//! - **Revogação**: `session.revoke()` e `revokeAll(usuário)` entram numa
//!   lista em memória com prazo (`oxact_security::revocation`); cookie
//!   revogado vale como "sem sessão" e é apagado na resposta.
//!
//! Nada disso custa no caminho quente de quem não usa: sem renovação, sem
//! chave antiga e sem revogações, `refresh` volta antes de ler o cookie.

use std::sync::Arc;

use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use oxact_security::session::{self, Session};
use oxact_security::{MemoryRevocations, SessionKey, SessionKeys};
use serde_json::Value;

use crate::App;
use crate::actions::{Security, now};

/// Tempo de vida padrão de uma sessão: 7 dias.
pub(crate) const DEFAULT_TTL_SECS: i64 = 7 * 24 * 60 * 60;

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Chaveiro, prazos e lista de revogação a partir da config.
pub(crate) fn security(config: crate::SecurityConfig) -> anyhow::Result<Security> {
    let current = match &config.secret {
        Some(secret) => {
            SessionKey::from_secret(secret).map_err(|e| anyhow::anyhow!("OXACT_SECRET: {e}"))?
        }
        None => {
            tracing::warn!("OXACT_SECRET não definido: sessões não sobrevivem a um restart");
            SessionKey::random()
        }
    };
    let previous = config
        .previous_secrets
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|secret| {
            SessionKey::from_secret(secret)
                .map_err(|e| anyhow::anyhow!("OXACT_PREVIOUS_SECRETS: {e}"))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    if previous.len() > oxact_security::session::MAX_PREVIOUS_KEYS {
        anyhow::bail!(
            "OXACT_PREVIOUS_SECRETS: no máximo {} chaves antigas",
            oxact_security::session::MAX_PREVIOUS_KEYS
        );
    }
    let keys = SessionKeys::new(current, previous);
    if keys.has_previous() {
        tracing::info!(
            kid = keys.current().kid(),
            "rotação de chave de sessão: as antigas só verificam"
        );
    }
    let ttl = config
        .session_max_age_secs
        .filter(|ttl| *ttl > 0)
        .unwrap_or(DEFAULT_TTL_SECS);
    // Draft mode: chave própria, do mesmo segredo, com outro rótulo
    // (`oxact_security::draft`). Só o segredo atual: um preview dura um
    // dia, e trocar o segredo encerra os previews abertos.
    let draft = config.secret.as_deref().map_or_else(
        oxact_security::draft::DraftKey::random,
        oxact_security::draft::DraftKey::from_secret,
    );
    Ok(Security {
        keys,
        draft,
        rate: oxact_security::RateLimiter::default(),
        secure_cookies: config.secure_cookies,
        session_ttl_secs: ttl,
        sliding: config.sliding_sessions,
        revocations: Arc::new(MemoryRevocations::new(ttl)),
    })
}

/// `revokeAll` pedido por uma action (`reply.revokeAll`: lista de usuários).
pub(crate) fn revoke_all(app: &App, reply: &Value) {
    let Some(users) = reply.get("revokeAll").and_then(Value::as_array) else {
        return;
    };
    let now = now_ms();
    for user in users.iter().filter_map(Value::as_str) {
        app.security.revocations.revoke_user(user, now);
        tracing::info!(user, "sessões do usuário revogadas");
    }
}

/// `session.revoke()`: só a sessão com que a action rodou.
pub(crate) fn revoke(app: &App, current: Option<&Session>) {
    if let Some(session) = current {
        match &session.sid {
            Some(sid) => app
                .security
                .revocations
                .revoke_session(sid, session.expires_at),
            // Cookie de antes do `sid`: só dá para revogar o usuário inteiro.
            None => app
                .security
                .revocations
                .revoke_user(&session.user, now_ms()),
        }
    }
}

/// O `Set-Cookie` que esta requisição pede para a sessão: assinar de novo com
/// a chave atual, renovar o prazo ou apagar um cookie revogado ou inválido.
/// Calculado antes de atender (os headers da requisição seguem adiante).
pub(crate) fn refresh(security: &Security, headers: &HeaderMap) -> Option<HeaderValue> {
    if !(security.sliding || security.keys.has_previous() || !security.revocations.is_empty()) {
        return None;
    }
    let cookies = headers.get(header::COOKIE)?.to_str().ok()?;
    let value = session::cookie_value(cookies)?;
    let now = now();
    let delete =
        || HeaderValue::from_str(&session::set_cookie(None, 0, security.secure_cookies)).ok();
    let Some(decoded) = security.keys.decode(value, now) else {
        return delete();
    };
    if security.revocations.is_revoked(&decoded.session, now) {
        return delete();
    }
    let mut renewed = decoded.session;
    let mut changed = decoded.stale_key;
    // Passou da metade da vida (em segundos inteiros: a metade conta).
    if security.sliding && (renewed.expires_at - now) * 2 <= security.session_ttl_secs {
        renewed.expires_at = now + security.session_ttl_secs;
        changed = true;
    }
    if !changed {
        return None;
    }
    // Cookie de antes do `sid`: ganha um agora, para poder ser revogado sozinho.
    if renewed.sid.is_none() {
        renewed.sid = Some(session::new_sid());
    }
    let encoded = security.keys.encode(&renewed);
    let line = session::set_cookie(
        Some(&encoded),
        renewed.expires_at - now,
        security.secure_cookies,
    );
    HeaderValue::from_str(&line).ok()
}

/// Põe o cookie de `refresh` na resposta, a menos que ela já mexa na sessão
/// (signIn/signOut) ou possa ir para um cache compartilhado.
pub(crate) fn apply(response: &mut Response, cookie: HeaderValue) {
    if response.status() == StatusCode::NOT_MODIFIED {
        return;
    }
    let headers = response.headers_mut();
    let prefix = format!("{}=", session::COOKIE_NAME);
    let touches_session = headers
        .get_all(header::SET_COOKIE)
        .iter()
        .any(|v| v.as_bytes().starts_with(prefix.as_bytes()));
    let public = headers
        .get(header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("public"));
    if touches_session || public {
        return;
    }
    headers.append(header::SET_COOKIE, cookie);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SecurityConfig;

    fn config(secret: &str, previous: &[&str], sliding: bool) -> SecurityConfig {
        SecurityConfig {
            secret: Some(secret.into()),
            previous_secrets: previous.iter().map(|s| (*s).to_owned()).collect(),
            sliding_sessions: sliding,
            session_max_age_secs: Some(1000),
            ..SecurityConfig::default()
        }
    }

    fn with_cookie(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("a=1; rr_session={value}")).unwrap(),
        );
        headers
    }

    fn cookie_of(line: &HeaderValue) -> String {
        let text = line.to_str().unwrap();
        text.strip_prefix("rr_session=")
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned()
    }

    const OLD: &str = "segredo-antigo-com-mais-de-32-caracteres";
    const NEW: &str = "segredo-novo-com-bem-mais-de-32-caracteres";

    #[test]
    fn nothing_to_do_without_rotation_sliding_or_revocations() {
        let security = security(config(NEW, &[], false)).unwrap();
        let session = Session::issue("ana".into(), Default::default(), now() + 10, now_ms());
        let headers = with_cookie(&security.keys.encode(&session));
        assert!(refresh(&security, &headers).is_none());
        assert!(refresh(&security, &with_cookie("lixo")).is_none());
        assert_eq!(
            security.session(&headers).map(|s| s.user),
            Some("ana".into())
        );
    }

    #[test]
    fn old_key_cookie_is_accepted_and_resigned() {
        let before = security(config(OLD, &[], false)).unwrap();
        let session = Session::issue("ana".into(), Default::default(), now() + 900, now_ms());
        let headers = with_cookie(&before.keys.encode(&session));

        let after = security(config(NEW, &[OLD], false)).unwrap();
        assert_eq!(after.session(&headers), Some(session.clone()));
        let line = refresh(&after, &headers).expect("assina de novo");
        let resigned = cookie_of(&line);
        assert!(resigned.starts_with(after.keys.current().kid()));
        let decoded = after.keys.decode(&resigned, now()).unwrap();
        assert!(!decoded.stale_key);
        assert_eq!(decoded.session, session, "mesmo sid, iat e prazo");
        // Já com a chave nova: nada a fazer.
        assert!(refresh(&after, &with_cookie(&resigned)).is_none());
        // Sem a chave antiga no chaveiro, o cookie velho é apagado.
        let dropped = security(config(NEW, &[], true)).unwrap();
        assert_eq!(dropped.session(&headers), None);
        let line = refresh(&dropped, &headers).unwrap();
        assert!(line.to_str().unwrap().contains("Max-Age=0"));
    }

    #[test]
    fn sliding_renews_after_half_life() {
        let security = security(config(NEW, &[], true)).unwrap();
        let young = Session::issue("ana".into(), Default::default(), now() + 900, now_ms());
        assert!(refresh(&security, &with_cookie(&security.keys.encode(&young))).is_none());
        let old = Session {
            expires_at: now() + 100,
            ..young.clone()
        };
        let line = refresh(&security, &with_cookie(&security.keys.encode(&old))).unwrap();
        assert!(line.to_str().unwrap().contains("Max-Age=1000"));
        let renewed = security
            .keys
            .decode(&cookie_of(&line), now())
            .unwrap()
            .session;
        assert_eq!((renewed.sid, renewed.iat), (young.sid, young.iat));
        assert!(renewed.expires_at >= now() + 999);
    }

    #[test]
    fn revoked_cookie_is_anonymous_and_deleted() {
        let security = security(config(NEW, &[], false)).unwrap();
        let a = Session::issue("ana".into(), Default::default(), now() + 900, now_ms() - 5);
        let b = Session::issue("bia".into(), Default::default(), now() + 900, now_ms() - 5);
        let (ha, hb) = (
            with_cookie(&security.keys.encode(&a)),
            with_cookie(&security.keys.encode(&b)),
        );
        security
            .revocations
            .revoke_session(a.sid.as_deref().unwrap(), a.expires_at);
        assert_eq!(security.session(&ha), None);
        assert!(security.session(&hb).is_some());
        assert!(
            refresh(&security, &ha)
                .unwrap()
                .to_str()
                .unwrap()
                .contains("Max-Age=0")
        );
        assert!(refresh(&security, &hb).is_none());
        security.revocations.revoke_user("bia", now_ms());
        assert_eq!(security.session(&hb), None);
        // Login novo depois do revokeAll vale.
        let again = Session::issue("bia".into(), Default::default(), now() + 900, now_ms());
        assert!(
            security
                .session(&with_cookie(&security.keys.encode(&again)))
                .is_some()
        );
    }

    #[test]
    fn apply_respects_session_changes_and_public_cache() {
        let cookie = HeaderValue::from_static("rr_session=x; Path=/");
        let mut plain = Response::new(axum::body::Body::empty());
        apply(&mut plain, cookie.clone());
        assert_eq!(
            plain.headers().get_all(header::SET_COOKIE).iter().count(),
            1
        );

        let mut signed_in = Response::new(axum::body::Body::empty());
        signed_in.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static("rr_session=novo"),
        );
        apply(&mut signed_in, cookie.clone());
        assert_eq!(
            signed_in
                .headers()
                .get_all(header::SET_COOKIE)
                .iter()
                .count(),
            1
        );

        let mut asset = Response::new(axum::body::Body::empty());
        asset.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=3600"),
        );
        apply(&mut asset, cookie);
        assert!(asset.headers().get(header::SET_COOKIE).is_none());
    }

    /// Sessão e draft mode vêm do mesmo segredo, com chaves derivadas
    /// diferentes: nenhum cookie vale no lugar do outro, nem com rotação,
    /// renovação ou revogação ligadas.
    #[test]
    fn session_and_draft_cookies_never_cross() {
        use oxact_security::draft;
        let security = security(config(NEW, &[OLD], true)).unwrap();
        let old_draft = draft::DraftKey::from_secret(OLD);
        let now = now();
        let session = Session::issue("ana".into(), Default::default(), now + 900, now_ms());
        let session_cookie = security.keys.encode(&session);
        let draft_token = security.draft.issue(now);

        // O token de draft no lugar da sessão: sem sessão, e o cookie
        // inválido é apagado (a rotação está ligada).
        let as_session = with_cookie(&draft_token);
        assert_eq!(security.session(&as_session), None);
        assert!(
            refresh(&security, &as_session)
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("rr_session=;")
        );
        // Nem o draft do segredo antigo (que ainda verifica sessões).
        assert_eq!(security.session(&with_cookie(&old_draft.issue(now))), None);

        // A sessão (atual, antiga ou do formato sem kid) no lugar do draft.
        assert!(!security.draft.verify(&session_cookie, now));
        let old_session = SessionKey::from_secret(OLD).unwrap().encode(&session);
        assert!(!security.draft.verify(&old_session, now));
        assert!(!old_draft.verify(&old_session, now));

        // Os dois juntos no header: cada um lido pelo nome certo.
        let mut both = HeaderMap::new();
        both.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!(
                "rr_draft={draft_token}; rr_session={session_cookie}"
            ))
            .unwrap(),
        );
        assert_eq!(security.session(&both).map(|s| s.user), Some("ana".into()));
        let cookies = both.get(header::COOKIE).unwrap().to_str().unwrap();
        assert!(
            security
                .draft
                .verify(draft::cookie_value(cookies).unwrap(), now)
        );
        // Sessão nova e válida: nada a renovar; o draft não é tocado.
        assert!(refresh(&security, &both).is_none());

        // Revogar a sessão não mexe no draft, e o draft não revive a sessão.
        security
            .revocations
            .revoke_session(session.sid.as_deref().unwrap(), session.expires_at);
        assert_eq!(security.session(&both), None);
        assert!(
            security
                .draft
                .verify(draft::cookie_value(cookies).unwrap(), now)
        );

        // O cookie que o refresh devolve é o da sessão, nunca o do draft.
        let line = refresh(&security, &both).unwrap();
        assert!(line.to_str().unwrap().starts_with("rr_session="));
    }

    proptest::proptest! {
        // Para qualquer sessão e qualquer instante: o cookie de uma nunca é
        // aceito pela outra chave.
        #[test]
        fn draft_and_session_tokens_are_disjoint(
            user in ".{1,20}",
            issued in 1i64..4_000_000_000,
            expires in 1i64..4_000_000_000,
        ) {
            let security = security(config(NEW, &[OLD], false)).unwrap();
            let session = Session::issue(user, Default::default(), expires, issued);
            let cookie = security.keys.encode(&session);
            proptest::prop_assert!(!security.draft.verify(&cookie, issued));
            let token = security.draft.issue(issued);
            proptest::prop_assert!(security.keys.decode(&token, 0).is_none());
        }
    }

    #[test]
    fn rejects_bad_previous_secrets() {
        assert!(security(config(NEW, &["curto"], false)).is_err());
        let many: Vec<String> = (0..9).map(|i| format!("{i}{}", "x".repeat(40))).collect();
        let refs: Vec<&str> = many.iter().map(String::as_str).collect();
        assert!(security(config(NEW, &refs, false)).is_err());
    }
}
