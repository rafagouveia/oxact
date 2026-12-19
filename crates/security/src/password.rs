//! Hash de senha com Argon2id (parâmetros padrão recomendados pela RFC 9106).
//! É CPU-pesado de propósito: chame fora do event loop.

use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use argon2::{Argon2, PasswordHash};

pub fn hash(password: &str) -> Result<String, String> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(|e| e.to_string())
}

/// `false` para senha errada ou hash malformado.
pub fn verify(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|parsed| {
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed)
                .is_ok()
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    #[test]
    fn hashes_and_verifies() {
        let hash = super::hash("correta").unwrap();
        assert!(hash.starts_with("$argon2id$"));
        assert!(super::verify("correta", &hash));
        assert!(!super::verify("errada", &hash));
        assert!(!super::verify("correta", "lixo"));
        assert_ne!(super::hash("correta").unwrap(), hash, "salt aleatório");
    }
}
