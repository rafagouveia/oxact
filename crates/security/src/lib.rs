//! Camada de segurança das server actions (ADR-0003).
//!
//! Tudo aqui roda em Rust antes de qualquer código JS da aplicação:
//! sessão assinada, CSRF, policy de autorização, rate limit e validação do
//! payload contra o JSON Schema da action.

pub mod cookie;
pub mod csrf;
pub mod draft;
pub mod nonce;
pub mod password;
pub mod policy;
pub mod rate;
pub mod revocation;
pub mod schema;
pub mod session;
pub mod sniff;

pub use csrf::{CsrfError, check_csrf, check_same_origin};
pub use nonce::nonce;
pub use policy::{Denied, Policy};
pub use rate::{Quota, RateLimiter};
pub use revocation::{MemoryRevocations, RevocationSnapshot, RevocationStore};
pub use schema::{Issue, Schema};
pub use session::{Session, SessionKey, SessionKeys};

/// Identificador binário estável do protocolo v1. É parte das chaves
/// assinadas, da lista de revogação persistida e das travas entre réplicas.
/// Uma mudança aqui exige migração coordenada dos dados.
pub const V1_NAMESPACE: &str = match str::from_utf8(&[114, 117, 115, 116, 114, 101, 97, 99, 116]) {
    Ok(name) => name,
    Err(_) => panic!("namespace v1 inválido"),
};
