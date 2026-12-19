//! O app empacotado (ADR-0006: deploy de um arquivo).
//!
//! `oxact build --binary` gera um executável que é o próprio `oxact`
//! com o app anexado no fim:
//!
//! ```text
//! [executável][blobs][cabeçalho JSON][u64 tamanho do cabeçalho][u64 tamanho dos blobs]["RRAPP001"]
//! ```
//!
//! Ao iniciar, o binário lê só o trailer e o payload do fim do próprio arquivo.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use bytes::Bytes;
use serde::{Deserialize, Serialize};

pub mod prerender;
pub use prerender::{PageMeta, Prerendered};

const MAGIC: &[u8; 8] = b"RRAPP001";
const TRAILER_LEN: u64 = 8 + 8 + 8;

/// Um arquivo do cliente com as variantes comprimidas, se valerem a pena.
#[derive(Debug, Clone)]
pub struct Asset {
    /// Caminho da URL (ex.: `/assets/entry-client-abc.js`).
    pub path: String,
    pub content_type: &'static str,
    pub identity: Bytes,
    pub brotli: Option<Bytes>,
    pub gzip: Option<Bytes>,
}

/// Tudo que o servidor precisa para rodar o app.
#[derive(Debug, Clone, Default)]
pub struct AppBundle {
    /// Bundle de servidor (ESM). Usado quando não há snapshot.
    pub server_bundle: String,
    /// Snapshot do V8 com o bundle já avaliado.
    pub snapshot: Option<Bytes>,
    /// URL do entry do cliente (`/assets/entry-client-…js`).
    pub client_entry: String,
    pub assets: Vec<Asset>,
    /// `oxact.json`: a config do app avaliada no build (ADR-0015).
    pub config: Option<String>,
    /// Páginas pré-renderizadas no build (SSG), já comprimidas.
    pub prerendered: Vec<Prerendered>,
}

#[derive(Serialize, Deserialize)]
struct Header {
    server_bundle: Span,
    snapshot: Option<Span>,
    client_entry: String,
    assets: Vec<AssetHeader>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    config: Option<String>,
    /// Campo novo e opcional: executáveis antigos não têm.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    prerendered: Vec<PageHeader>,
}

#[derive(Serialize, Deserialize)]
struct PageHeader {
    meta: PageMeta,
    identity: Span,
    brotli: Option<Span>,
    gzip: Option<Span>,
}

#[derive(Serialize, Deserialize)]
struct AssetHeader {
    path: String,
    identity: Span,
    brotli: Option<Span>,
    gzip: Option<Span>,
}

#[derive(Serialize, Deserialize, Clone, Copy)]
struct Span(u64, u64);

/// Copia `exe` para `out` e anexa o app. O resultado é executável.
pub fn write_executable(exe: &Path, out: &Path, bundle: &AppBundle) -> io::Result<u64> {
    let mut blobs: Vec<u8> = Vec::new();
    let mut push = |bytes: &[u8]| {
        let span = Span(blobs.len() as u64, bytes.len() as u64);
        blobs.extend_from_slice(bytes);
        span
    };
    let server_bundle = push(bundle.server_bundle.as_bytes());
    let snapshot = bundle.snapshot.as_deref().map(&mut push);
    let assets = bundle
        .assets
        .iter()
        .map(|asset| AssetHeader {
            path: asset.path.clone(),
            identity: push(&asset.identity),
            brotli: asset.brotli.as_deref().map(&mut push),
            gzip: asset.gzip.as_deref().map(&mut push),
        })
        .collect();
    let prerendered = bundle
        .prerendered
        .iter()
        .map(|page| PageHeader {
            meta: page.meta.clone(),
            identity: push(&page.identity),
            brotli: page.brotli.as_deref().map(&mut push),
            gzip: page.gzip.as_deref().map(&mut push),
        })
        .collect();
    let header = serde_json::to_vec(&Header {
        server_bundle,
        snapshot,
        client_entry: bundle.client_entry.clone(),
        assets,
        config: bundle.config.clone(),
        prerendered,
    })?;

    // Binário sem payload antigo (se `exe` já for um app empacotado).
    let base_len = executable_len(exe)?;
    let mut source = File::open(exe)?;
    let tmp = out.with_extension("tmp");
    let mut file = File::create(&tmp)?;
    io::copy(&mut (&mut source).take(base_len), &mut file)?;
    file.write_all(&blobs)?;
    file.write_all(&header)?;
    file.write_all(&(header.len() as u64).to_le_bytes())?;
    file.write_all(&(blobs.len() as u64).to_le_bytes())?;
    file.write_all(MAGIC)?;
    file.sync_all()?;
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    }
    std::fs::rename(&tmp, out)?;
    Ok(std::fs::metadata(out)?.len())
}

/// Tamanho do executável sem o payload (o arquivo todo, se não houver).
fn executable_len(path: &Path) -> io::Result<u64> {
    let mut file = File::open(path)?;
    Ok(match read_trailer(&mut file)? {
        Some((header_len, blobs_len, total)) => total - TRAILER_LEN - header_len - blobs_len,
        None => file.metadata()?.len(),
    })
}

fn read_trailer(file: &mut File) -> io::Result<Option<(u64, u64, u64)>> {
    let total = file.metadata()?.len();
    if total < TRAILER_LEN {
        return Ok(None);
    }
    file.seek(SeekFrom::End(-(TRAILER_LEN as i64)))?;
    let mut trailer = [0u8; TRAILER_LEN as usize];
    file.read_exact(&mut trailer)?;
    if &trailer[16..] != MAGIC {
        return Ok(None);
    }
    let header_len = u64::from_le_bytes(trailer[0..8].try_into().expect("8 bytes"));
    let blobs_len = u64::from_le_bytes(trailer[8..16].try_into().expect("8 bytes"));
    if header_len + blobs_len + TRAILER_LEN > total {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "payload corrompido",
        ));
    }
    Ok(Some((header_len, blobs_len, total)))
}

/// O app anexado a este executável, se houver.
pub fn read_embedded() -> io::Result<Option<AppBundle>> {
    read_from(&std::env::current_exe()?)
}

pub fn read_from(path: &Path) -> io::Result<Option<AppBundle>> {
    let mut file = File::open(path)?;
    let Some((header_len, blobs_len, total)) = read_trailer(&mut file)? else {
        return Ok(None);
    };
    let start = total - TRAILER_LEN - header_len - blobs_len;
    file.seek(SeekFrom::Start(start))?;
    let mut blobs = vec![0u8; blobs_len as usize];
    file.read_exact(&mut blobs)?;
    let mut header = vec![0u8; header_len as usize];
    file.read_exact(&mut header)?;
    let header: Header = serde_json::from_slice(&header)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

    let blobs = Bytes::from(blobs);
    let slice = |span: Span| -> io::Result<Bytes> {
        let (offset, len) = (span.0 as usize, span.1 as usize);
        if offset + len > blobs.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "payload corrompido",
            ));
        }
        Ok(blobs.slice(offset..offset + len))
    };
    let server_bundle = String::from_utf8(slice(header.server_bundle)?.to_vec())
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let snapshot = header.snapshot.map(slice).transpose()?;
    let assets = header
        .assets
        .into_iter()
        .map(|a| {
            Ok(Asset {
                content_type: content_type(&a.path),
                identity: slice(a.identity)?,
                brotli: a.brotli.map(slice).transpose()?,
                gzip: a.gzip.map(slice).transpose()?,
                path: a.path,
            })
        })
        .collect::<io::Result<_>>()?;
    let prerendered = header
        .prerendered
        .into_iter()
        .map(|page| {
            Ok(Prerendered {
                identity: slice(page.identity)?,
                brotli: page.brotli.map(slice).transpose()?,
                gzip: page.gzip.map(slice).transpose()?,
                meta: page.meta,
            })
        })
        .collect::<io::Result<_>>()?;
    Ok(Some(AppBundle {
        server_bundle,
        snapshot,
        client_entry: header.client_entry,
        assets,
        config: header.config,
        prerendered,
    }))
}

pub fn content_type(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
    {
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        "xml" => "application/xml",
        "wasm" => "application/wasm",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

fn compressible(content_type: &str) -> bool {
    content_type.starts_with("text/")
        || content_type.contains("javascript")
        || content_type.contains("json")
        || content_type.contains("xml")
        || content_type.contains("svg")
        || content_type == "application/wasm"
        || content_type == "font/ttf"
}

/// Brotli (qualidade máxima) e gzip, só quando economizam pelo menos 10%.
pub fn compress(
    content: &[u8],
    content_type: &str,
    quality: u32,
) -> (Option<Vec<u8>>, Option<Vec<u8>>) {
    if content.len() < 1024 || !compressible(content_type) {
        return (None, None);
    }
    let worth =
        |compressed: Vec<u8>| (compressed.len() * 10 < content.len() * 9).then_some(compressed);

    let mut brotli = Vec::new();
    // Janela do tamanho do conteúdo (cabe inteiro nela, o resultado não piora):
    // com a de 4 MiB fixa, o nível 11 alocava e varria tabelas enormes para
    // cada página de 1 KB do SSG.
    let bits = usize::BITS - content.len().leading_zeros() + 1;
    let params = brotli::enc::BrotliEncoderParams {
        quality: quality.min(11) as i32,
        lgwin: bits.clamp(10, 22) as i32,
        ..Default::default()
    };
    let br = brotli::BrotliCompress(&mut &content[..], &mut brotli, &params)
        .ok()
        .and_then(|_| worth(brotli));

    let level = if quality >= 9 {
        flate2::Compression::best()
    } else {
        flate2::Compression::fast()
    };
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), level);
    let gz = encoder
        .write_all(content)
        .ok()
        .and_then(|_| encoder.finish().ok())
        .and_then(worth);
    (br, gz)
}

/// Escreve `.br` e `.gz` ao lado de cada arquivo comprimível de `dir`.
/// Devolve (arquivos, bytes originais, bytes em brotli).
pub fn precompress_dir(dir: &Path) -> io::Result<(usize, u64, u64)> {
    let mut stats = (0, 0, 0);
    for (path, _) in walk(dir)? {
        let content = std::fs::read(&path)?;
        let (br, gz) = compress(&content, content_type(&path.to_string_lossy()), 11);
        let br_len = br.as_ref().map_or(content.len(), Vec::len);
        stats.0 += 1;
        stats.1 += content.len() as u64;
        stats.2 += br_len as u64;
        if let Some(br) = br {
            std::fs::write(sibling(&path, "br"), br)?;
        }
        if let Some(gz) = gz {
            std::fs::write(sibling(&path, "gz"), gz)?;
        }
    }
    Ok(stats)
}

fn sibling(path: &Path, extension: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".");
    name.push(extension);
    PathBuf::from(name)
}

/// Arquivos públicos de `dir` (sem `.vite/` e sem as variantes comprimidas).
fn walk(dir: &Path) -> io::Result<Vec<(PathBuf, String)>> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in std::fs::read_dir(&current)? {
            let entry = entry?;
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.file_type()?.is_dir() {
                if name != ".vite" {
                    stack.push(path);
                }
                continue;
            }
            if name.ends_with(".br") || name.ends_with(".gz") {
                continue;
            }
            let relative = path
                .strip_prefix(dir)
                .map_err(io::Error::other)?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((path, format!("/{relative}")));
        }
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(out)
}

/// Carrega `dir` (a pasta `dist/client`) para a memória, com as variantes
/// `.br`/`.gz` que existirem.
pub fn load_dir(dir: &Path) -> io::Result<Vec<Asset>> {
    walk(dir)?
        .into_iter()
        .map(|(path, url)| {
            let read = |ext: &str| std::fs::read(sibling(&path, ext)).ok().map(Bytes::from);
            Ok(Asset {
                content_type: content_type(&url),
                identity: Bytes::from(std::fs::read(&path)?),
                brotli: read("br"),
                gzip: read("gz"),
                path: url,
            })
        })
        .collect()
}

/// ETag forte do conteúdo: os primeiros 128 bits do SHA-256, em hex. Cada
/// variante comprimida acrescenta um sufixo (`-br`, `-gz`), porque um ETag
/// forte identifica os bytes exatos da resposta.
pub fn etag(content: &[u8]) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(content);
    let mut out = String::with_capacity(34);
    out.push('"');
    for byte in &digest[..16] {
        out.push_str(&format!("{byte:02x}"));
    }
    out.push('"');
    out
}

/// ETag de uma variante: `"hash"`, `"hash-br"`, `"hash-gz"` ou `"hash-zstd"`.
pub fn variant_etag(etag: &str, encoding: Option<&str>) -> String {
    match encoding {
        None => etag.to_owned(),
        Some(encoding) => {
            let suffix = if encoding == "gzip" { "gz" } else { encoding };
            format!("{}-{suffix}\"", etag.trim_end_matches('"'))
        }
    }
}

/// `If-None-Match` casa com `etag`? Comparação fraca (RFC 9110: `W/` não
/// importa no GET) e `*` casa com qualquer representação.
pub fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    if_none_match.split(',').any(|candidate| {
        let candidate = candidate.trim();
        candidate == "*" || candidate.strip_prefix("W/").unwrap_or(candidate) == etag
    })
}

/// Arquivos estáticos em memória, indexados pelo caminho da URL. O ETag de
/// cada um é calculado uma vez, ao carregar (o conteúdo nunca muda depois).
#[derive(Debug, Default)]
pub struct StaticFiles(HashMap<String, (Asset, String)>);

impl StaticFiles {
    pub fn new(assets: Vec<Asset>) -> Self {
        Self(
            assets
                .into_iter()
                .map(|a| {
                    let tag = etag(&a.identity);
                    (a.path.clone(), (a, tag))
                })
                .collect(),
        )
    }

    pub fn get(&self, path: &str) -> Option<&Asset> {
        self.0.get(path).map(|(asset, _)| asset)
    }

    /// O arquivo e o ETag da versão sem compressão (ver `variant_etag`).
    pub fn lookup(&self, path: &str) -> Option<(&Asset, &str)> {
        self.0.get(path).map(|(asset, tag)| (asset, tag.as_str()))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// Codificação preferida pelo cliente entre as disponíveis.
pub fn negotiate<'a>(asset: &'a Asset, accept_encoding: &str) -> (&'a Bytes, Option<&'static str>) {
    let accepts = |name: &str| {
        accept_encoding.split(',').any(|part| {
            let mut pieces = part.trim().split(';');
            let encoding = pieces.next().unwrap_or("").trim();
            let q = pieces
                .find_map(|p| p.trim().strip_prefix("q="))
                .and_then(|q| q.parse::<f32>().ok())
                .unwrap_or(1.0);
            encoding.eq_ignore_ascii_case(name) && q > 0.0
        })
    };
    if let Some(br) = asset.brotli.as_ref().filter(|_| accepts("br")) {
        return (br, Some("br"));
    }
    if let Some(gz) = asset.gzip.as_ref().filter(|_| accepts("gzip")) {
        return (gz, Some("gzip"));
    }
    (&asset.identity, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(path: &str, content: &[u8]) -> Asset {
        let (br, gz) = compress(content, content_type(path), 11);
        Asset {
            path: path.into(),
            content_type: content_type(path),
            identity: Bytes::copy_from_slice(content),
            brotli: br.map(Bytes::from),
            gzip: gz.map(Bytes::from),
        }
    }

    #[test]
    fn compresses_text_and_negotiates() {
        let js = "console.log('oxact');\n".repeat(200);
        let a = asset("/assets/app.js", js.as_bytes());
        assert!(a.brotli.as_ref().unwrap().len() < js.len() / 10);
        assert_eq!(negotiate(&a, "gzip, deflate, br").1, Some("br"));
        assert_eq!(negotiate(&a, "gzip").1, Some("gzip"));
        assert_eq!(negotiate(&a, "br;q=0, gzip").1, Some("gzip"));
        assert_eq!(negotiate(&a, "").1, None);
        let png = asset("/logo.png", &[7u8; 4096]);
        assert!(png.brotli.is_none(), "imagens não são recomprimidas");
    }

    #[test]
    fn etags() {
        let files = StaticFiles::new(vec![asset("/a.js", b"um"), asset("/b.js", b"dois")]);
        let (_, a) = files.lookup("/a.js").unwrap();
        let (_, b) = files.lookup("/b.js").unwrap();
        assert_ne!(a, b);
        assert_eq!(a, etag(b"um"), "o mesmo conteúdo dá o mesmo ETag");
        assert!(a.starts_with('"') && a.ends_with('"') && a.len() == 34);
        let br = variant_etag(a, Some("br"));
        assert_eq!(br, format!("{}-br\"", &a[..33]));
        assert_eq!(variant_etag(a, Some("gzip")), format!("{}-gz\"", &a[..33]));
        assert!(etag_matches(a, a));
        assert!(etag_matches(&format!("W/{a}"), a));
        assert!(etag_matches(&format!("\"x\", {br}"), &br));
        assert!(etag_matches("*", a));
        assert!(
            !etag_matches(&br, a),
            "a variante brotli não serve como a crua"
        );
    }

    #[test]
    fn executable_roundtrip_replaces_old_payload() {
        let dir = std::env::temp_dir().join(format!("rr-bundle-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("oxact");
        std::fs::write(&exe, b"#!/bin/sh\necho binario\n").unwrap();
        let bundle = AppBundle {
            server_bundle: "globalThis.x = 1;".into(),
            snapshot: Some(Bytes::from_static(b"\x00snapshot")),
            client_entry: "/assets/entry.js".into(),
            assets: vec![asset(
                "/assets/entry.js",
                "let a = 1;\n".repeat(300).as_bytes(),
            )],
            config: Some(r#"{"redirects":[]}"#.into()),
            prerendered: vec![Prerendered {
                meta: PageMeta {
                    url: "/sobre".into(),
                    status: 200,
                    headers: vec![],
                    revalidate: 31_536_000.0,
                    tags: vec![],
                    query: vec![],
                    nonce: None,
                    etag: "\"x\"".into(),
                },
                identity: Bytes::from_static(b"<html>sobre</html>"),
                brotli: Some(Bytes::from_static(b"br")),
                gzip: None,
            }],
        };
        let out = dir.join("app");
        write_executable(&exe, &out, &bundle).unwrap();
        assert!(std::fs::read(&out).unwrap().starts_with(b"#!/bin/sh"));
        let read = read_from(&out).unwrap().expect("payload");
        assert_eq!(read.server_bundle, bundle.server_bundle);
        assert_eq!(read.snapshot, bundle.snapshot);
        assert_eq!(read.config, bundle.config);
        assert_eq!(read.assets[0].identity, bundle.assets[0].identity);
        assert_eq!(read.assets[0].brotli, bundle.assets[0].brotli);
        assert_eq!(read.prerendered[0].meta, bundle.prerendered[0].meta);
        assert_eq!(read.prerendered[0].identity, bundle.prerendered[0].identity);
        assert_eq!(read.prerendered[0].brotli, bundle.prerendered[0].brotli);

        // Empacotar de novo a partir do app não acumula payloads.
        let again = dir.join("app2");
        write_executable(&out, &again, &bundle).unwrap();
        assert_eq!(
            std::fs::metadata(&again).unwrap().len(),
            std::fs::metadata(&out).unwrap().len()
        );
        assert!(read_from(&exe).unwrap().is_none());
    }
}
