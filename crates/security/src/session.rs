//! Sessão em cookie assinado (HMAC-SHA256). O conteúdo é visível ao usuário
//! (não é criptografado), mas não pode ser alterado sem a chave.
//!
//! Formato: `<kid>.<payload>.<assinatura>`. O `kid` identifica a chave que
//! assinou (derivado dela, sem revelar nada), para rotacionar o segredo sem
//! derrubar ninguém: a chave atual assina, as antigas só verificam
//! ([`SessionKeys`]). Cookies do formato anterior (`<payload>.<assinatura>`,
//! sem `kid`) ainda são aceitos, conferidos com todas as chaves.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

pub const COOKIE_NAME: &str = "rr_session";
/// Navegadores aceitam ~4 KB por cookie.
const MAX_COOKIE_LEN: usize = 4096;
/// Chaves antigas aceitas ao mesmo tempo (cada uma custa um HMAC num cookie
/// sem `kid`).
pub const MAX_PREVIOUS_KEYS: usize = 8;

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
pub struct SessionKey {
    key: [u8; 32],
    /// 8 caracteres base64url, derivados da chave (não dá para voltar a ela).
    kid: String,
}

impl std::fmt::Debug for SessionKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SessionKey({})", self.kid)
    }
}

impl SessionKey {
    /// Deriva a chave de um segredo (`OXACT_SECRET`), que precisa de pelo
    /// menos 32 bytes.
    pub fn from_secret(secret: &str) -> Result<Self, String> {
        if secret.len() < 32 {
            return Err("o segredo precisa de pelo menos 32 caracteres".into());
        }
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(
            format!("{}-session-v1", crate::V1_NAMESPACE).as_bytes(),
        )
        .map_err(|e| e.to_string())?;
        mac.update(secret.as_bytes());
        Ok(Self::from_bytes(mac.finalize().into_bytes().into()))
    }

    /// Chave aleatória: sessões não sobrevivem a um restart.
    pub fn random() -> Self {
        let mut key = [0u8; 32];
        getrandom::fill(&mut key).expect("fonte de aleatoriedade do sistema");
        Self::from_bytes(key)
    }

    fn from_bytes(key: [u8; 32]) -> Self {
        let mut mac =
            <HmacSha256 as KeyInit>::new_from_slice(&key).expect("HMAC aceita qualquer tamanho");
        mac.update(crate::V1_NAMESPACE.as_bytes());
        mac.update(b"-kid");
        let kid = B64.encode(&mac.finalize().into_bytes()[..6]);
        Self { key, kid }
    }

    /// Identificador público da chave (vai no cookie).
    pub fn kid(&self) -> &str {
        &self.kid
    }

    fn mac(&self) -> HmacSha256 {
        <HmacSha256 as KeyInit>::new_from_slice(&self.key).expect("HMAC aceita qualquer tamanho")
    }

    pub fn encode(&self, session: &Session) -> String {
        let payload = B64.encode(serde_json::to_vec(session).expect("sessão serializável"));
        let mut mac = self.mac();
        mac.update(self.kid.as_bytes());
        mac.update(b".");
        mac.update(payload.as_bytes());
        let signature = B64.encode(mac.finalize().into_bytes());
        format!("{}.{payload}.{signature}", self.kid)
    }

    /// `None` para cookie ausente, adulterado, malformado, expirado ou de
    /// outra chave.
    pub fn decode(&self, value: &str, now_unix: i64) -> Option<Session> {
        SessionKeys::new(self.clone(), Vec::new())
            .decode(value, now_unix)
            .map(|decoded| decoded.session)
    }

    /// Confere a assinatura (tempo constante). `kid` vazio: formato antigo.
    fn verify(&self, kid: &str, payload: &str, signature: &[u8]) -> bool {
        let mut mac = self.mac();
        if !kid.is_empty() {
            mac.update(kid.as_bytes());
            mac.update(b".");
        }
        mac.update(payload.as_bytes());
        mac.verify_slice(signature).is_ok()
    }
}

/// A chave atual (assina e verifica) e as antigas (só verificam).
#[derive(Debug, Clone)]
pub struct SessionKeys {
    current: SessionKey,
    previous: Vec<SessionKey>,
}

/// Uma sessão válida e o que fazer com o cookie dela.
#[derive(Debug, Clone, PartialEq)]
pub struct Decoded {
    pub session: Session,
    /// Assinado por uma chave antiga (ou no formato sem `kid`): assine de novo
    /// com a atual.
    pub stale_key: bool,
}

impl SessionKeys {
    /// As antigas que repetem a atual (ou umas às outras) são ignoradas; acima
    /// de [`MAX_PREVIOUS_KEYS`], as excedentes também.
    pub fn new(current: SessionKey, previous: Vec<SessionKey>) -> Self {
        let mut unique: Vec<SessionKey> = Vec::new();
        for key in previous {
            if key.kid != current.kid && unique.iter().all(|k| k.kid != key.kid) {
                unique.push(key);
            }
        }
        unique.truncate(MAX_PREVIOUS_KEYS);
        Self {
            current,
            previous: unique,
        }
    }

    pub fn current(&self) -> &SessionKey {
        &self.current
    }

    pub fn has_previous(&self) -> bool {
        !self.previous.is_empty()
    }

    pub fn encode(&self, session: &Session) -> String {
        self.current.encode(session)
    }

    /// `None` para cookie ausente, adulterado, malformado ou expirado.
    pub fn decode(&self, value: &str, now_unix: i64) -> Option<Decoded> {
        if value.len() > MAX_COOKIE_LEN {
            return None;
        }
        let mut parts = value.split('.');
        let (kid, payload, signature) =
            match (parts.next(), parts.next(), parts.next(), parts.next()) {
                (Some(kid), Some(payload), Some(signature), None) => (kid, payload, signature),
                (Some(payload), Some(signature), None, None) => ("", payload, signature),
                _ => return None,
            };
        let signature = B64.decode(signature).ok()?;
        let key = if kid.is_empty() {
            // Formato antigo: qualquer chave do chaveiro.
            std::iter::once(&self.current)
                .chain(&self.previous)
                .find(|key| key.verify("", payload, &signature))?
        } else {
            let key = std::iter::once(&self.current)
                .chain(&self.previous)
                .find(|key| key.kid == kid)?;
            if !key.verify(kid, payload, &signature) {
                return None;
            }
            key
        };
        let session: Session = serde_json::from_slice(&B64.decode(payload).ok()?).ok()?;
        (session.expires_at > now_unix).then(|| Decoded {
            stale_key: kid.is_empty() || key.kid != self.current.kid,
            session,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Session {
    /// Identificador do usuário autenticado.
    pub user: String,
    /// Dados públicos da sessão (ex.: `roles`, nome). Visíveis ao usuário.
    #[serde(default)]
    pub data: serde_json::Map<String, serde_json::Value>,
    /// Expiração (segundos Unix).
    pub expires_at: i64,
    /// Identificador desta sessão (aleatório), para revogá-la sozinha.
    /// Cookies antigos não têm.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sid: Option<String>,
    /// Quando o login aconteceu (milissegundos Unix): o `revokeAll` de um
    /// usuário derruba as sessões emitidas antes dele. Sem `iat`, a sessão
    /// conta como emitida no início dos tempos.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iat: Option<i64>,
}

impl Session {
    /// Sessão nova de um login: `sid` aleatório e `iat` de agora.
    pub fn issue(
        user: String,
        data: serde_json::Map<String, serde_json::Value>,
        expires_at: i64,
        now_ms: i64,
    ) -> Self {
        Self {
            user,
            data,
            expires_at,
            sid: Some(new_sid()),
            iat: Some(now_ms),
        }
    }

    pub fn roles(&self) -> impl Iterator<Item = &str> {
        self.data
            .get("roles")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(serde_json::Value::as_str)
    }
}

/// 128 bits aleatórios em base64url.
pub fn new_sid() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("fonte de aleatoriedade do sistema");
    B64.encode(bytes)
}

/// Valor do cookie `rr_session` no header `Cookie`, se houver.
pub fn cookie_value(cookie_header: &str) -> Option<&str> {
    cookie_header.split(';').find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == COOKIE_NAME).then_some(value)
    })
}

/// Header `Set-Cookie` para gravar (`Some`) ou apagar (`None`) a sessão.
pub fn set_cookie(value: Option<&str>, max_age_secs: i64, secure: bool) -> String {
    let secure = if secure { "; Secure" } else { "" };
    match value {
        Some(value) => format!(
            "{COOKIE_NAME}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age_secs}{secure}"
        ),
        None => format!("{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{secure}"),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn accepts_v1_cookie_fixture() {
        let key = SessionKey::from_secret(&"1".repeat(32)).unwrap();
        assert_eq!(key.decode("fJhQgX_1.eyJ1c2VyIjoiYW5hIiwiZXhwaXJlc19hdCI6MjAwMH0.9qZ3E-GeT54-3yfc-plSvxt6WyqkUmDGifMsGeFnjMA", 1001).unwrap().user, "ana");
    }

    use super::*;
    use proptest::prelude::*;

    fn session() -> Session {
        let mut data = serde_json::Map::new();
        data.insert("roles".into(), serde_json::json!(["admin"]));
        Session {
            user: "ana".into(),
            data,
            expires_at: 2_000,
            ..Default::default()
        }
    }

    fn key(n: u8) -> SessionKey {
        SessionKey::from_secret(&char::from(b'a' + n).to_string().repeat(32)).unwrap()
    }

    /// O formato anterior a esta versão: `payload.assinatura`, sem `kid`.
    fn legacy(key: &SessionKey, session: &Session) -> String {
        let payload = B64.encode(serde_json::to_vec(session).unwrap());
        let mut mac = key.mac();
        mac.update(payload.as_bytes());
        format!("{payload}.{}", B64.encode(mac.finalize().into_bytes()))
    }

    #[test]
    fn roundtrip_and_expiry() {
        let key = SessionKey::random();
        let encoded = key.encode(&session());
        assert!(encoded.starts_with(&format!("{}.", key.kid())));
        assert_eq!(encoded.split('.').count(), 3);
        assert_eq!(key.decode(&encoded, 1_000), Some(session()));
        assert_eq!(key.decode(&encoded, 2_000), None, "expirada");
        assert_eq!(session().roles().collect::<Vec<_>>(), ["admin"]);
    }

    #[test]
    fn rejects_tampering_and_other_keys() {
        let key = SessionKey::random();
        let encoded = key.encode(&session());
        let mut parts = encoded.split('.');
        let (kid, payload, signature) = (
            parts.next().unwrap(),
            parts.next().unwrap(),
            parts.next().unwrap(),
        );
        let forged = B64.encode(br#"{"user":"admin","data":{},"expires_at":9999999999}"#);
        assert_eq!(key.decode(&format!("{kid}.{forged}.{signature}"), 0), None);
        assert_eq!(
            key.decode(&format!("{kid}.{payload}.{}", B64.encode([0u8; 32])), 0),
            None
        );
        // O kid entra na assinatura: trocar o kid invalida.
        let other = SessionKey::random();
        assert_eq!(
            SessionKeys::new(key.clone(), vec![other.clone()])
                .decode(&format!("{}.{payload}.{signature}", other.kid()), 0),
            None
        );
        // Sem o kid, a assinatura (que o cobre) não confere no formato antigo.
        assert_eq!(key.decode(&format!("{payload}.{signature}"), 0), None);
        assert_eq!(SessionKey::random().decode(&encoded, 0), None);
    }

    #[test]
    fn secret_derivation_is_stable_and_validated() {
        let a = SessionKey::from_secret(&"s".repeat(32)).unwrap();
        let b = SessionKey::from_secret(&"s".repeat(32)).unwrap();
        assert_eq!(a.kid(), b.kid());
        assert_eq!(b.decode(&a.encode(&session()), 0), Some(session()));
        assert!(SessionKey::from_secret("curto").is_err());
        assert_ne!(key(0).kid(), key(1).kid());
    }

    #[test]
    fn rotation_keeps_old_cookies_and_asks_to_resign() {
        let (old, new) = (key(0), key(1));
        let cookie = old.encode(&session());
        let ring = SessionKeys::new(new.clone(), vec![old.clone()]);
        let decoded = ring.decode(&cookie, 0).unwrap();
        assert_eq!(decoded.session, session());
        assert!(decoded.stale_key, "assinado pela chave antiga");
        let fresh = ring.encode(&decoded.session);
        assert!(!ring.decode(&fresh, 0).unwrap().stale_key);
        // A chave antiga saiu do chaveiro: o cookie velho morre.
        assert_eq!(
            SessionKeys::new(new.clone(), vec![]).decode(&cookie, 0),
            None
        );
        // Quem só tem a antiga não aceita o que a nova assinou.
        assert_eq!(old.decode(&fresh, 0), None);
    }

    #[test]
    fn legacy_cookies_without_kid_still_work() {
        let (old, new) = (key(0), key(1));
        let cookie = legacy(&old, &session());
        let decoded = SessionKeys::new(new.clone(), vec![old.clone()])
            .decode(&cookie, 0)
            .unwrap();
        assert!(decoded.stale_key);
        assert_eq!(decoded.session, session());
        assert!(
            SessionKeys::new(old.clone(), vec![])
                .decode(&cookie, 0)
                .unwrap()
                .stale_key
        );
        assert_eq!(SessionKeys::new(new, vec![]).decode(&cookie, 0), None);
    }

    #[test]
    fn ring_drops_duplicates_and_caps_previous_keys() {
        let ring = SessionKeys::new(key(0), (0..12).map(key).chain([key(3)]).collect());
        assert_eq!(ring.previous.len(), MAX_PREVIOUS_KEYS);
        assert!(ring.previous.iter().all(|k| k.kid() != key(0).kid()));
    }

    #[test]
    fn issued_sessions_carry_sid_and_iat() {
        let a = Session::issue("ana".into(), serde_json::Map::new(), 10, 1_234);
        let b = Session::issue("ana".into(), serde_json::Map::new(), 10, 1_234);
        assert_eq!(a.iat, Some(1_234));
        assert_ne!(a.sid, b.sid);
        assert_eq!(a.sid.as_deref().map(str::len), Some(22));
        let key = key(0);
        assert_eq!(key.decode(&key.encode(&a), 0), Some(a));
    }

    #[test]
    fn parses_cookie_header() {
        assert_eq!(
            cookie_value("a=1; rr_session=abc.def; b=2"),
            Some("abc.def")
        );
        assert_eq!(cookie_value("rr_sessionx=1"), None);
        assert!(
            set_cookie(Some("v"), 60, true).contains("HttpOnly; SameSite=Lax; Max-Age=60; Secure")
        );
    }

    fn ring() -> (SessionKeys, Vec<String>) {
        let ring = SessionKeys::new(key(2), vec![key(0), key(1)]);
        let mut valid = vec![
            key(0).encode(&session()),
            key(1).encode(&session()),
            key(2).encode(&session()),
            legacy(&key(0), &session()),
        ];
        valid.push(key(2).encode(&Session::issue(
            "bia".into(),
            serde_json::Map::new(),
            9_000,
            1,
        )));
        (ring, valid)
    }

    proptest! {
        // Entrada hostil nunca causa pânico nem é aceita sem assinatura válida.
        #[test]
        fn decode_never_panics(value in ".{0,600}") {
            let key = SessionKey::random();
            prop_assert_eq!(key.decode(&value, 0), None);
        }

        // Três partes com o kid certo e o resto arbitrário: nunca aceito.
        #[test]
        fn known_kid_with_garbage_is_rejected(
            which in 0u8..3,
            payload in "[A-Za-z0-9_-]{0,200}",
            signature in "[A-Za-z0-9_=.-]{0,90}",
        ) {
            let (ring, _) = ring();
            let value = format!("{}.{payload}.{signature}", key(which).kid());
            prop_assert_eq!(ring.decode(&value, 0), None);
        }

        // Qualquer byte trocado num cookie válido o invalida (com qualquer
        // chave do chaveiro e nos dois formatos).
        #[test]
        fn any_mutation_of_a_valid_cookie_is_rejected(
            pick in 0usize..5,
            position in any::<prop::sample::Index>(),
            byte in any::<u8>(),
        ) {
            let (ring, valid) = ring();
            let original = &valid[pick];
            let mut bytes = original.clone().into_bytes();
            let at = position.index(bytes.len());
            prop_assume!(bytes[at] != byte);
            bytes[at] = byte;
            let mutated = String::from_utf8_lossy(&bytes).into_owned();
            prop_assume!(&mutated != original);
            let decoded = ring.decode(&mutated, 0);
            // A única mutação aceita seria uma que o base64 ignora (bits de
            // preenchimento do último caractere): a sessão tem que ser a mesma.
            if let Some(decoded) = decoded {
                prop_assert_eq!(Some(decoded.session), ring.decode(original, 0).map(|d| d.session));
            }
        }

        // Cookies emitidos pelo chaveiro voltam idênticos, com qualquer
        // conteúdo no `data` e no usuário.
        #[test]
        fn roundtrip_with_arbitrary_content(user in ".{1,40}", value in ".{0,80}", expires in 1i64..i64::MAX) {
            let (ring, _) = ring();
            let mut data = serde_json::Map::new();
            data.insert("x".into(), serde_json::Value::String(value));
            let session = Session::issue(user, data, expires, 7);
            let decoded = ring.decode(&ring.encode(&session), 0).unwrap();
            prop_assert!(!decoded.stale_key);
            prop_assert_eq!(decoded.session, session);
        }

        // Concatenar, cortar ou repetir partes de cookies válidos nunca gera
        // uma sessão nova.
        #[test]
        fn splicing_valid_cookies_is_rejected(a in 0usize..5, b in 0usize..5, cut in 0usize..400) {
            let (ring, valid) = ring();
            let (x, y) = (&valid[a], &valid[b]);
            let spliced = format!("{}{}", &x[..cut.min(x.len())], &y[cut.min(y.len())..]);
            if spliced != *x && spliced != *y
                && let Some(decoded) = ring.decode(&spliced, 0) {
                let known: Vec<Session> = valid.iter().filter_map(|v| ring.decode(v, 0)).map(|d| d.session).collect();
                prop_assert!(known.contains(&decoded.session));
            }
        }
    }
}
