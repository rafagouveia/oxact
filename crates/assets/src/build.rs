//! Variantes geradas no `oxact build`.
//!
//! O plugin do Vite lista em `dist/client/_oxact/img/config.json` as
//! imagens usadas com `<Image>` (imports estáticos e arquivos de `public/`).
//! Aqui cada uma vira (larguras × qualidades × formatos) arquivos em
//! `dist/client/_oxact/img/`, que o executável único leva junto. Em runtime
//! não sobra trabalho para essas imagens.
//!
//! AVIF em Rust puro é lento: cada imagem é decodificada uma vez, as variantes
//! saem em paralelo (rayon) e ficam num cache em disco, pelo hash do arquivo,
//! entre um build e outro.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Instant;

use rayon::prelude::*;
use sha2::Digest;

use crate::config::Format;
use crate::process::{self, Effort, Kind, Limits};
use crate::service::{BuildManifest, MANIFEST_PATH, variant_path};

/// Dimensões e bytes do original, ou o motivo de a imagem ficar de fora.
type ImageResult = Result<((u32, u32), u64), String>;

/// Muda quando o encoder ou o esforço mudam: invalida o cache antigo.
const CACHE_VERSION: &str = "e9-2";

#[derive(Debug, Default)]
pub struct Report {
    pub images: usize,
    pub variants: usize,
    /// Variantes que vieram do cache em disco.
    pub cached: usize,
    /// Bytes dos originais.
    pub original_bytes: u64,
    /// Bytes da maior variante AVIF (ou WebP) de cada imagem.
    pub optimized_bytes: u64,
    pub ms: u128,
    pub skipped: Vec<(String, String)>,
}

/// Gera as variantes das imagens listadas no manifest de `client_dir`.
pub fn generate(client_dir: &Path, cache_dir: &Path) -> io::Result<Report> {
    let started = Instant::now();
    let manifest_file = client_dir.join(MANIFEST_PATH.trim_start_matches('/'));
    let Ok(raw) = std::fs::read(&manifest_file) else {
        return Ok(Report::default());
    };
    let mut manifest: BuildManifest =
        serde_json::from_slice(&raw).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    manifest.config = manifest.config.normalized();
    std::fs::create_dir_all(cache_dir)?;
    let config = &manifest.config;
    let limits = Limits {
        max_pixels: config.max_pixels,
        max_input_bytes: config.max_input_bytes,
    };
    let mut formats = config.formats.clone();
    let cached = AtomicUsize::new(0);
    let variants = AtomicUsize::new(0);
    let optimized = AtomicU64::new(0);

    let mut urls: Vec<String> = manifest.images.keys().cloned().collect();
    urls.sort();
    let results: Vec<(String, ImageResult)> = urls
        .par_iter()
        .map(|url| {
            let result = (|| {
                let file = client_dir.join(url.trim_start_matches('/'));
                let bytes = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
                let Kind::Raster(source) = process::sniff(&bytes) else {
                    return Err("não é JPEG, PNG, WebP nem GIF (servida como está)".into());
                };
                if process::is_animated(&bytes, source) {
                    return Err("animada (servida como está)".into());
                }
                let hash = hex(&sha2::Sha256::digest(&bytes)[..16]);
                let pixels = process::decode(&bytes, source, limits).map_err(|e| e.to_string())?;
                let (width, height) = (pixels.width, pixels.height);
                // Toda largura que um pedido pode resolver: as da allowlist até
                // a original, e a original para as maiores.
                let mut widths: Vec<u32> = config.sizes.iter().map(|&s| s.min(width)).collect();
                widths.sort_unstable();
                widths.dedup();
                // Só AVIF e WebP: o formato original (para o ~1% de navegadores
                // sem os dois) sai sob demanda em runtime, com cache. Gerar no
                // build custava uma cópia grande por largura no executável.
                let out_formats = formats.clone();
                let mut jobs: Vec<(u32, u8, Format)> = Vec::new();
                for &w in &widths {
                    for &q in &config.qualities {
                        for &f in &out_formats {
                            jobs.push((w, q, f));
                        }
                    }
                }
                jobs.par_iter().try_for_each(|&(w, q, format)| {
                    let target =
                        client_dir.join(variant_path(url, w, q, format).trim_start_matches('/'));
                    let cache_file = cache_dir.join(format!(
                        "{hash}.{w}w.q{q}.{CACHE_VERSION}.{}",
                        format.extension()
                    ));
                    let encoded = match std::fs::read(&cache_file) {
                        Ok(hit) => {
                            cached.fetch_add(1, Ordering::Relaxed);
                            hit
                        }
                        Err(_) => {
                            let resized = process::resize(
                                process::Pixels {
                                    width,
                                    height,
                                    data: pixels.data.clone(),
                                    alpha: pixels.alpha,
                                },
                                w,
                            )
                            .map_err(|e| e.to_string())?;
                            let encoded = process::encode(&resized, format, q, Effort::BUILD)
                                .map_err(|e| e.to_string())?;
                            let tmp = cache_file.with_extension("tmp");
                            if std::fs::write(&tmp, &encoded).is_ok() {
                                let _ = std::fs::rename(&tmp, &cache_file);
                            }
                            encoded
                        }
                    };
                    if let Some(parent) = target.parent() {
                        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    std::fs::write(&target, &encoded).map_err(|e| e.to_string())?;
                    variants.fetch_add(1, Ordering::Relaxed);
                    let best = formats.first().copied().unwrap_or(source);
                    if format == best && w == *widths.last().unwrap_or(&w) {
                        optimized.fetch_add(encoded.len() as u64, Ordering::Relaxed);
                    }
                    Ok::<_, String>(())
                })?;
                Ok(((width, height), bytes.len() as u64))
            })();
            (url.clone(), result)
        })
        .collect();

    formats.clear();
    let mut report = Report::default();
    for (url, result) in results {
        match result {
            Ok((dims, original)) => {
                report.images += 1;
                report.original_bytes += original;
                manifest.images.insert(url, dims);
            }
            Err(reason) => {
                manifest.images.remove(&url);
                report.skipped.push((url, reason));
            }
        }
    }
    // Dimensões reais (com a orientação do EXIF) para o servidor.
    std::fs::write(&manifest_file, serde_json::to_vec(&manifest)?)?;
    report.variants = variants.into_inner();
    report.cached = cached.into_inner();
    report.optimized_bytes = optimized.into_inner();
    report.ms = started.elapsed().as_millis();
    Ok(report)
}

/// Pasta do cache entre builds: `node_modules/.cache/oxact/images`.
pub fn default_cache_dir(app: &Path) -> PathBuf {
    let node_modules = app.join("node_modules");
    if node_modules.is_dir() {
        node_modules.join(".cache/oxact/images")
    } else {
        app.join(".oxact-cache/images")
    }
}

/// Metadados de uma imagem para o plugin do Vite: dimensões (com EXIF) e o
/// placeholder borrado. SVG e animações saem sem placeholder.
pub fn meta(bytes: &[u8]) -> serde_json::Value {
    let limits = Limits {
        max_pixels: 50_000_000,
        max_input_bytes: 50 * 1024 * 1024,
    };
    match process::sniff(bytes) {
        Kind::Raster(format) => {
            let blur = (!process::is_animated(bytes, format))
                .then(|| process::blur(bytes, format, limits).ok())
                .flatten();
            let (width, height) = match &blur {
                // As dimensões da decodificação já têm a orientação aplicada.
                Some(_) => process::decode(bytes, format, limits)
                    .map(|p| (p.width, p.height))
                    .unwrap_or_default(),
                None => process::dimensions(bytes, format).unwrap_or_default(),
            };
            serde_json::json!({
                "format": format.extension(),
                "width": width,
                "height": height,
                "blurDataURL": blur.as_ref().map(|b| b.data_url.clone()),
                "blurWidth": blur.as_ref().map(|b| b.width),
                "blurHeight": blur.as_ref().map(|b| b.height),
            })
        }
        Kind::Svg => serde_json::json!({ "format": "svg" }),
        Kind::Avif => serde_json::json!({ "format": "avif" }),
        Kind::Unknown => serde_json::json!({ "format": null }),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::tests::sample;

    #[test]
    fn generates_variants_and_reuses_cache() {
        let dir = std::env::temp_dir().join(format!("rr-img-build-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let client = dir.join("client");
        std::fs::create_dir_all(client.join("assets")).unwrap();
        std::fs::create_dir_all(client.join("_oxact/img")).unwrap();
        std::fs::write(client.join("assets/a.jpg"), sample(700, 350, Format::Jpeg)).unwrap();
        std::fs::write(
            client.join("icone.svg"),
            b"<svg xmlns='http://www.w3.org/2000/svg'/>",
        )
        .unwrap();
        let manifest = serde_json::json!({
            "config": { "sizes": [64, 640, 1080], "qualities": [75], "formats": ["avif", "webp"] },
            "images": { "/assets/a.jpg": [0, 0], "/icone.svg": [0, 0] }
        });
        std::fs::write(client.join("_oxact/img/config.json"), manifest.to_string()).unwrap();

        let cache = dir.join("cache");
        let report = generate(&client, &cache).unwrap();
        assert_eq!(report.images, 1);
        // Larguras 64, 640 e 700 (original) × AVIF e WebP.
        assert_eq!(report.variants, 6);
        assert_eq!(report.cached, 0);
        assert_eq!(report.skipped.len(), 1, "SVG fica de fora");
        for (w, f) in [(64, Format::Avif), (640, Format::Webp), (700, Format::Avif)] {
            let path = client.join(variant_path("/assets/a.jpg", w, 75, f).trim_start_matches('/'));
            assert!(path.exists(), "{}", path.display());
        }
        let written: BuildManifest =
            serde_json::from_slice(&std::fs::read(client.join("_oxact/img/config.json")).unwrap())
                .unwrap();
        assert_eq!(written.images["/assets/a.jpg"], (700, 350));

        let again = generate(&client, &cache).unwrap();
        assert_eq!(again.cached, 6, "segundo build vem todo do cache");
        let jpeg = variant_path("/assets/a.jpg", 640, 75, Format::Jpeg);
        assert!(
            !client.join(jpeg.trim_start_matches('/')).exists(),
            "original: só em runtime"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
