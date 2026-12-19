//! Arquivos enviados a uma action, guardados em disco pelo servidor HTTP.
//!
//! O JS nunca recebe um caminho: só um token aleatório, válido enquanto a
//! action roda. A leitura é sob demanda (`File.bytes()`, `stream()`), por
//! esta op, e só alcança os arquivos registrados aqui.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use deno_core::op2;
use deno_error::JsErrorBox;

/// Maior pedaço lido por chamada (o `stream()` do JS pede de 64 KiB).
const MAX_READ: usize = 16 * 1024 * 1024;

static FILES: LazyLock<Mutex<HashMap<String, (PathBuf, u64)>>> = LazyLock::new(Mutex::default);

fn files() -> std::sync::MutexGuard<'static, HashMap<String, (PathBuf, u64)>> {
    FILES.lock().unwrap_or_else(|e| e.into_inner())
}

/// Registra um arquivo e devolve o token que o JS usa para lê-lo. Solte o
/// [`UploadToken`] quando a action terminar.
pub fn register(path: PathBuf, size: u64) -> UploadToken {
    let token = oxact_security::nonce();
    files().insert(token.clone(), (path, size));
    UploadToken(token)
}

/// Enquanto existir, o JS consegue ler o arquivo.
#[derive(Debug)]
pub struct UploadToken(String);

impl UploadToken {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Drop for UploadToken {
    fn drop(&mut self) {
        files().remove(&self.0);
    }
}

/// `length` bytes a partir de `offset` (menos no fim do arquivo).
#[op2]
#[buffer]
pub(crate) async fn op_rr_upload_read(
    #[string] token: String,
    #[number] offset: u64,
    #[number] length: u64,
) -> Result<Vec<u8>, JsErrorBox> {
    let (path, size) = files()
        .get(&token)
        .cloned()
        .ok_or_else(|| JsErrorBox::generic("arquivo do upload não está mais disponível"))?;
    let start = offset.min(size);
    let length = usize::try_from(length.min(size - start))
        .unwrap_or(MAX_READ)
        .min(MAX_READ);
    tokio::task::spawn_blocking(move || {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = std::fs::File::open(&path)?;
        file.seek(SeekFrom::Start(start))?;
        let mut out = vec![0u8; length];
        file.read_exact(&mut out)?;
        Ok::<_, std::io::Error>(out)
    })
    .await
    .map_err(|e| JsErrorBox::generic(e.to_string()))?
    .map_err(|e| JsErrorBox::generic(format!("lendo o upload: {e}")))
}

#[cfg(test)]
mod tests {
    #[test]
    fn token_lives_until_dropped() {
        let token = super::register("/tmp/x".into(), 3);
        assert_eq!(token.as_str().len(), 24);
        assert!(super::files().contains_key(token.as_str()));
        let key = token.as_str().to_owned();
        drop(token);
        assert!(!super::files().contains_key(&key));
    }
}
