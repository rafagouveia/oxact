//! Draft mode (preview de CMS): um cookie assinado (HMAC-SHA256) que só o
//! Rust emite e confere. Chave própria, derivada do mesmo segredo das sessões
//! com outro rótulo: um token de preview nunca vale como sessão, nem o
//! contrário.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

pub const COOKIE_NAME: &str = "rr_draft";
/// Um preview vale por um dia; depois o editor liga de novo.
pub const MAX_AGE_SECS: i64 = 24 * 60 * 60;

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
pub struct DraftKey([u8; 32]);

impl std::fmt::Debug for DraftKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DraftKey(..)")
    }
}

impl DraftKey {
    /// Deriva a chave do segredo do app (`OXACT_SECRET`).
    pub fn from_secret(secret: &str) -> Self {
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(
            format!("{}-draft-v1", crate::V1_NAMESPACE).as_bytes(),
        )
        .expect("HMAC aceita qualquer tamanho");
        mac.update(secret.as_bytes());
        Self(mac.finalize().into_bytes().into())
    }

    /// Chave aleatória (sem segredo): o preview não sobrevive a um restart.
    pub fn random() -> Self {
        let mut key = [0u8; 32];
        getrandom::fill(&mut key).expect("fonte de aleatoriedade do sistema");
        Self(key)
    }

    fn mac(&self, issued: i64) -> HmacSha256 {
        let mut mac =
            <HmacSha256 as KeyInit>::new_from_slice(&self.0).expect("HMAC aceita qualquer tamanho");
        mac.update(b"draft:");
        mac.update(issued.to_string().as_bytes());
        mac
    }

    /// Token novo, emitido agora.
    pub fn issue(&self, now_unix: i64) -> String {
        let signature = B64.encode(self.mac(now_unix).finalize().into_bytes());
        format!("{now_unix}.{signature}")
    }

    /// O token é deste servidor e ainda vale?
    pub fn verify(&self, token: &str, now_unix: i64) -> bool {
        if token.len() > 128 {
            return false;
        }
        let Some((issued, signature)) = token.split_once('.') else {
            return false;
        };
        let Ok(issued) = issued.parse::<i64>() else {
            return false;
        };
        let Ok(signature) = B64.decode(signature) else {
            return false;
        };
        if issued > now_unix + 60 || now_unix - issued >= MAX_AGE_SECS {
            return false;
        }
        self.mac(issued).verify_slice(&signature).is_ok()
    }
}

/// O valor do cookie de preview no header `Cookie`, se houver.
pub fn cookie_value(cookie_header: &str) -> Option<&str> {
    cookie_header.split(';').find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == COOKIE_NAME).then_some(value)
    })
}

/// `Set-Cookie` para ligar (`Some(token)`) ou desligar (`None`) o preview.
/// `HttpOnly` e `SameSite=Lax` sempre; `Secure` como as sessões.
pub fn set_cookie(token: Option<&str>, secure: bool) -> String {
    let secure = if secure { "; Secure" } else { "" };
    match token {
        Some(token) => format!(
            "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={MAX_AGE_SECS}{secure}"
        ),
        None => format!("{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{secure}"),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn accepts_v1_cookie_fixture() {
        let key = DraftKey::from_secret(&"1".repeat(32));
        assert!(key.verify("1000.YZckFq__UF8-XsK5iU-vDFFlYaAkOWPyecBch0JmOE0", 1001));
    }

    use super::*;

    #[test]
    fn issues_and_verifies() {
        let key = DraftKey::from_secret(&"s".repeat(32));
        let token = key.issue(1_000);
        assert!(key.verify(&token, 1_000));
        assert!(key.verify(&token, 1_000 + MAX_AGE_SECS - 1));
        assert!(!key.verify(&token, 1_000 + MAX_AGE_SECS), "expirado");
        assert!(!key.verify(&token, 0), "emitido no futuro");
        assert!(!DraftKey::random().verify(&token, 1_000), "outra chave");
        assert!(!DraftKey::from_secret(&"t".repeat(32)).verify(&token, 1_000));
    }

    #[test]
    fn rejects_tampering() {
        let key = DraftKey::random();
        let token = key.issue(5_000);
        let (_, signature) = token.split_once('.').unwrap();
        assert!(!key.verify(&format!("5001.{signature}"), 5_001));
        assert!(!key.verify("1", 5_000));
        assert!(!key.verify("", 5_000));
        assert!(!key.verify("x.y", 5_000));
        assert!(!key.verify(&"1".repeat(200), 5_000));
    }

    #[test]
    fn independent_from_the_session_key() {
        // Mesmo segredo, rótulos diferentes: as assinaturas não se cruzam.
        let secret = "s".repeat(32);
        let draft = DraftKey::from_secret(&secret);
        let session = crate::SessionKey::from_secret(&secret).unwrap();
        let fake = crate::Session {
            user: "x".into(),
            data: Default::default(),
            expires_at: i64::MAX,
            ..Default::default()
        };
        assert!(!draft.verify(&session.encode(&fake), 1_000));
        assert_eq!(session.decode(&draft.issue(1_000), 1_000), None);
    }

    #[test]
    fn cookie_header() {
        assert_eq!(cookie_value("a=1; rr_draft=1.abc"), Some("1.abc"));
        assert_eq!(cookie_value("rr_draftx=1"), None);
        assert!(set_cookie(Some("t"), true).contains("HttpOnly; SameSite=Lax"));
        assert!(set_cookie(Some("t"), true).ends_with("; Secure"));
        assert!(set_cookie(None, false).contains("Max-Age=0"));
    }
}
