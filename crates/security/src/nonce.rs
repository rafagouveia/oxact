//! Nonce da Content-Security-Policy: um valor novo por resposta HTML.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;

/// 128 bits aleatórios em base64 (o formato que a CSP aceita em `'nonce-…'`).
pub fn nonce() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("fonte de aleatoriedade do sistema");
    B64.encode(bytes)
}

#[cfg(test)]
mod tests {
    #[test]
    fn unique_and_header_safe() {
        let a = super::nonce();
        assert_eq!(a.len(), 24);
        assert_ne!(a, super::nonce());
        assert!(
            a.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
        );
    }
}
