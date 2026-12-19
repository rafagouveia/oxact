//! Páginas pré-renderizadas no build (SSG), já comprimidas.
//!
//! No `dist`, ficam em `server/prerender/`: um `manifest.json` com os metadados
//! e, para cada página, `<n>.html` e as variantes `.br`/`.gz`. No executável
//! único, vão como blobs ao lado dos assets. No boot, o servidor as põe no
//! ISR: o primeiro acesso já é um HIT.

use std::io;
use std::path::Path;

use bytes::Bytes;
use serde::{Deserialize, Serialize};

/// Pasta das páginas dentro de `dist/server`.
pub const PRERENDER_DIR: &str = "prerender";

/// Metadados de uma página (o que não é o corpo).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageMeta {
    /// Chave do ISR: o caminho (e só a query que a rota lista em `cache.query`).
    pub url: String,
    pub status: u16,
    /// Headers da renderização, sem a diretiva interna do ISR.
    pub headers: Vec<(String, String)>,
    /// Segundos até a página ficar velha (um ano para as estáticas).
    pub revalidate: f64,
    pub tags: Vec<String>,
    /// Parâmetros de query que fazem parte da chave (`cache.query`).
    pub query: Vec<String>,
    /// Nonce da CSP que a renderização pôs nos scripts.
    pub nonce: Option<String>,
    pub etag: String,
}

/// Uma página pronta para servir.
#[derive(Debug, Clone)]
pub struct Prerendered {
    pub meta: PageMeta,
    pub identity: Bytes,
    pub brotli: Option<Bytes>,
    pub gzip: Option<Bytes>,
}

/// Sem `#[serde(flatten)]`: com o `arbitrary_precision` do `serde_json`
/// (ligado por alguma dependência no workspace), ele não lê números.
#[derive(Serialize, Deserialize)]
struct DiskEntry {
    meta: PageMeta,
    file: String,
}

/// Grava as páginas em `dir` (apaga o que havia).
pub fn write_dir(dir: &Path, pages: &[Prerendered]) -> io::Result<()> {
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    std::fs::create_dir_all(dir)?;
    let mut entries = Vec::with_capacity(pages.len());
    for (index, page) in pages.iter().enumerate() {
        let file = format!("{index}.html");
        std::fs::write(dir.join(&file), &page.identity)?;
        if let Some(br) = &page.brotli {
            std::fs::write(dir.join(format!("{file}.br")), br)?;
        }
        if let Some(gz) = &page.gzip {
            std::fs::write(dir.join(format!("{file}.gz")), gz)?;
        }
        entries.push(DiskEntry {
            meta: page.meta.clone(),
            file,
        });
    }
    let manifest = serde_json::to_vec_pretty(&entries).map_err(io::Error::other)?;
    std::fs::write(dir.join("manifest.json"), manifest)
}

/// Lê as páginas de `dir`; sem a pasta (build sem SSG), nenhuma.
pub fn read_dir(dir: &Path) -> io::Result<Vec<Prerendered>> {
    let manifest = match std::fs::read(dir.join("manifest.json")) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let entries: Vec<DiskEntry> = serde_json::from_slice(&manifest)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    entries
        .into_iter()
        .map(|entry| {
            if entry.file.contains(['/', '\\']) || entry.file.starts_with('.') {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "arquivo inválido no manifest",
                ));
            }
            let path = dir.join(&entry.file);
            let read = |ext: &str| {
                std::fs::read(dir.join(format!("{}.{ext}", entry.file)))
                    .ok()
                    .map(Bytes::from)
            };
            Ok(Prerendered {
                identity: std::fs::read(&path)?.into(),
                brotli: read("br"),
                gzip: read("gz"),
                meta: entry.meta,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_on_disk() {
        let dir = std::env::temp_dir().join(format!("rr-prerender-{}", std::process::id()));
        let page = Prerendered {
            meta: PageMeta {
                url: "/blog/a".into(),
                status: 200,
                headers: vec![("vary".into(), "cookie".into())],
                revalidate: 60.0,
                tags: vec!["posts".into()],
                query: vec![],
                nonce: Some("n".into()),
                etag: "\"e\"".into(),
            },
            identity: Bytes::from_static(b"<html>a</html>"),
            brotli: Some(Bytes::from_static(b"br")),
            gzip: None,
        };
        write_dir(&dir, std::slice::from_ref(&page)).unwrap();
        let back = read_dir(&dir).unwrap();
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].meta, page.meta);
        assert_eq!(back[0].identity, page.identity);
        assert_eq!(back[0].brotli.as_deref(), Some(&b"br"[..]));
        assert!(back[0].gzip.is_none());
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(
            read_dir(&dir).unwrap().is_empty(),
            "sem a pasta: nenhuma página"
        );
    }
}
