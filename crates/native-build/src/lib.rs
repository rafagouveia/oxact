//! Experimental: build de produção sem Node.
//!
//! Faz o que `vite build` + `vite build --ssr` fazem para um app oxact, com
//! o Rolldown (bundler) e o Oxc (TS/JSX) embutidos no binário. O resultado é o
//! mesmo `dist/` (cliente com manifest no formato do Vite e `server/entry.js`),
//! e o resto do `oxact build` (snapshot, pré-compressão) segue igual.
//!
//! Limites conhecidos: CSS só puro (sem PostCSS/Tailwind), sem plugins do Vite.

mod plugin;
mod routes;
mod use_server;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use anyhow::Context;
use rolldown::{Bundler, BundlerOptions, InputItem, OutputFormat, Platform, RawMinifyOptions};
use rolldown_common::Output;
use serde_json::{Value, json};
use sha2::Digest;

pub use plugin::patch_react_server;
use plugin::{CLIENT_ENTRY_ID, OxactPlugin};

/// Tempos de cada etapa, para o relatório do `oxact build`.
#[derive(Debug)]
pub struct Report {
    pub client_ms: u128,
    pub server_ms: u128,
    pub client_files: usize,
}

fn define() -> rolldown_utils::indexmap::FxIndexMap<String, String> {
    let mut map = rolldown_utils::indexmap::FxIndexMap::default();
    map.insert("process.env.NODE_ENV".into(), "\"production\"".into());
    map
}

/// Gera `dist/client` e `dist/server/entry.js` para o app em `root`.
pub async fn build(root: &Path) -> anyhow::Result<Report> {
    let root = root.canonicalize().context("pasta da aplicação")?;
    // A config é TypeScript avaliado no Node (ADR-0015): o build nativo ainda
    // não a lê, e ignorá-la mudaria o comportamento do app em silêncio.
    for name in [
        "oxact.config.ts",
        "oxact.config.mts",
        "oxact.config.js",
        "oxact.config.mjs",
    ] {
        if root.join(name).exists() {
            anyhow::bail!(
                "{name}: o build nativo (--native) ainda não lê a config; use o build com o Vite"
            );
        }
    }
    let app_dir = root.join("app");
    let dist = root.join("dist");
    let _ = std::fs::remove_dir_all(&dist);

    let started = Instant::now();
    let css = Arc::new(Mutex::new(HashMap::new()));
    let (manifest, client_files) = build_client(&root, &app_dir, &dist, Arc::clone(&css)).await?;
    let client_ms = started.elapsed().as_millis();

    let started = Instant::now();
    build_server(&root, &app_dir, &dist, &manifest).await?;
    Ok(Report {
        client_ms,
        server_ms: started.elapsed().as_millis(),
        client_files,
    })
}

async fn build_client(
    root: &Path,
    app_dir: &Path,
    dist: &Path,
    css: Arc<Mutex<HashMap<String, String>>>,
) -> anyhow::Result<(String, usize)> {
    let out = dist.join("client");
    let options = BundlerOptions {
        input: Some(vec![InputItem {
            name: Some("entry-client".into()),
            import: CLIENT_ENTRY_ID.into(),
        }]),
        cwd: Some(root.to_path_buf()),
        dir: Some(out.to_string_lossy().into_owned()),
        format: Some(OutputFormat::Esm),
        platform: Some(Platform::Browser),
        entry_filenames: Some("assets/[name]-[hash].js".to_owned().into()),
        chunk_filenames: Some("assets/[name]-[hash].js".to_owned().into()),
        minify: Some(RawMinifyOptions::Bool(true)),
        define: Some(define()),
        ..Default::default()
    };
    let plugin = OxactPlugin {
        root: root.to_path_buf(),
        app_dir: app_dir.to_path_buf(),
        server: false,
        client_manifest: None,
        css: Arc::clone(&css),
    };
    let mut bundler = Bundler::with_plugins(
        options,
        vec![rolldown_plugin::__inner::Pluginable::new_shared(plugin)],
    )
    .map_err(|e| anyhow::anyhow!("rolldown (cliente): {e:?}"))?;
    let output = bundler
        .write()
        .await
        .map_err(|e| anyhow::anyhow!("rolldown (cliente): {e:?}"))?;

    let css = css
        .lock()
        .map_err(|_| anyhow::anyhow!("lock do CSS"))?
        .clone();
    let chunks: Vec<_> = output
        .assets
        .iter()
        .filter_map(|asset| match asset {
            Output::Chunk(chunk) => Some(chunk),
            Output::Asset(_) => None,
        })
        .collect();

    // Chave de cada chunk no manifest, no formato do Vite: caminho do módulo de
    // fachada relativo à raiz, ou `_arquivo` para chunks compartilhados.
    let key_of = |chunk: &rolldown_common::OutputChunk| -> String {
        match chunk.facade_module_id.as_ref().map(|id| id.to_string()) {
            Some(id) if id.starts_with('\0') => id.trim_start_matches('\0').to_owned(),
            Some(id) => rel(root, Path::new(&id)),
            None => format!("_{}", chunk.filename),
        }
    };
    let by_file: HashMap<String, String> = chunks
        .iter()
        .map(|chunk| (chunk.filename.to_string(), key_of(chunk)))
        .collect();

    let mut manifest = BTreeMap::new();
    let mut files = chunks.len();
    for chunk in &chunks {
        // CSS dos módulos deste chunk, na ordem de execução.
        let styles: Vec<&String> = chunk
            .module_ids
            .iter()
            .filter_map(|id| css.get(&id.to_string()))
            .collect();
        let mut css_files = Vec::new();
        if !styles.is_empty() {
            let text: String = styles
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            let hash = hex8(&text);
            let name = format!("assets/{}-{hash}.css", chunk.name);
            std::fs::write(out.join(&name), &text)?;
            css_files.push(name);
            files += 1;
        }
        let mut entry = json!({
            "file": chunk.filename.to_string(),
            "imports": chunk.imports.iter().filter_map(|f| by_file.get(f.as_str())).collect::<Vec<_>>(),
        });
        if chunk.is_entry {
            entry["isEntry"] = Value::Bool(true);
        }
        if chunk.is_dynamic_entry {
            entry["isDynamicEntry"] = Value::Bool(true);
        }
        if !css_files.is_empty() {
            entry["css"] = json!(css_files);
        }
        manifest.insert(key_of(chunk), entry);
    }
    let manifest = serde_json::to_string_pretty(&manifest)?;
    std::fs::create_dir_all(out.join(".vite"))?;
    std::fs::write(out.join(".vite/manifest.json"), &manifest)?;
    Ok((manifest, files))
}

async fn build_server(
    root: &Path,
    app_dir: &Path,
    dist: &Path,
    manifest: &str,
) -> anyhow::Result<()> {
    let options = BundlerOptions {
        input: Some(vec![InputItem {
            name: Some("entry".into()),
            import: "virtual:oxact/entry-server".into(),
        }]),
        cwd: Some(root.to_path_buf()),
        dir: Some(dist.join("server").to_string_lossy().into_owned()),
        format: Some(OutputFormat::Esm),
        // O V8 embutido não é Node: resolve como navegador/worker.
        platform: Some(Platform::Browser),
        entry_filenames: Some("entry.js".to_owned().into()),
        minify: Some(RawMinifyOptions::Bool(true)),
        define: Some(define()),
        ..Default::default()
    };
    let plugin = OxactPlugin {
        root: root.to_path_buf(),
        app_dir: app_dir.to_path_buf(),
        server: true,
        client_manifest: Some(manifest.to_owned()),
        css: Arc::default(),
    };
    let mut bundler = Bundler::with_plugins(
        options,
        vec![rolldown_plugin::__inner::Pluginable::new_shared(plugin)],
    )
    .map_err(|e| anyhow::anyhow!("rolldown (servidor): {e:?}"))?;
    let output = bundler
        .write()
        .await
        .map_err(|e| anyhow::anyhow!("rolldown (servidor): {e:?}"))?;
    let chunks = output
        .assets
        .iter()
        .filter(|asset| matches!(asset, Output::Chunk(_)))
        .count();
    anyhow::ensure!(
        chunks == 1,
        "o bundle de servidor precisa ser um arquivo só (saíram {chunks} chunks)"
    );
    Ok(())
}

fn rel(root: &Path, file: &Path) -> String {
    file.strip_prefix(root)
        .unwrap_or(file)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn hex8(text: &str) -> String {
    let digest = sha2::Sha256::digest(text.as_bytes());
    digest.iter().take(4).map(|b| format!("{b:02x}")).collect()
}

/// Pasta `app/` padrão (exposta para testes).
pub fn app_dir(root: &Path) -> PathBuf {
    root.join("app")
}
