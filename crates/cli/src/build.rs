//! `oxact build`: produz um build de produção pronto para servir.

use std::path::Path;
use std::process::Command;
use std::time::Instant;

use anyhow::{Context, bail};

/// Opções das etapas de assets (Fase 12).
pub struct Assets {
    pub analyze: bool,
    pub strict_budgets: bool,
    /// `--static <dir>`: exporta um site estático em vez de um servidor.
    pub static_dir: Option<std::path::PathBuf>,
    /// `--warm <warm.json>`: as URLs mais acessadas entram no executável.
    pub warm: Option<std::path::PathBuf>,
}

pub fn run(
    app: &Path,
    binary: Option<&Path>,
    skip_vite: bool,
    assets: &Assets,
) -> anyhow::Result<()> {
    if let Some(out) = binary
        && out.is_dir()
    {
        bail!(
            "--binary {}: é uma pasta; informe o caminho do arquivo (ex.: dist/app)",
            out.display()
        );
    }
    let app = app
        .canonicalize()
        .with_context(|| format!("pasta da aplicação {}", app.display()))?;
    let dist = app.join("dist");
    let started = Instant::now();

    if !skip_vite {
        let vite = app.join("node_modules/vite/bin/vite.js");
        if !vite.exists() {
            bail!(
                "Vite não encontrado em {}; rode o install da aplicação",
                vite.display()
            );
        }
        let runtime = oxact_server::js_runtime()?;
        // Modo RSC (ADR-0014): o primeiro `vite build` (o builder do
        // plugin-rsc) constrói todos os ambientes e já grava o entry.
        let entry = dist.join("server/entry.js");
        let _ = std::fs::remove_file(&entry);
        for args in [&["build"][..], &["build", "--ssr"][..]] {
            if args.len() == 2 && entry.exists() {
                break;
            }
            let status = Command::new(&runtime)
                .arg(&vite)
                .args(args)
                .current_dir(&app)
                .env("NODE_ENV", "production")
                // O plugin lê imagens (LQIP, dimensões) com este binário.
                .env("OXACT_BIN", std::env::current_exe()?)
                .status()
                .with_context(|| format!("rodando o Vite com {}", runtime.display()))?;
            if !status.success() {
                bail!("vite {} falhou ({status})", args.join(" "));
            }
        }
    }

    // Snapshot em outro processo: o V8 não mistura modos no mesmo processo.
    let bundle = dist.join("server/entry.js");
    let snapshot = dist.join("server/snapshot.bin");
    let t = Instant::now();
    let status = Command::new(std::env::current_exe()?)
        .arg("__snapshot")
        .arg(&bundle)
        .arg(&snapshot)
        .status()
        .context("gerando o snapshot")?;
    if !status.success() {
        bail!("não foi possível gerar o snapshot do V8 ({status})");
    }
    let snapshot_ms = t.elapsed().as_millis();

    println!();
    println!("oxact build");
    // Variantes das imagens antes da pré-compressão: entram no executável.
    crate::assets::images(&app, &dist)?;

    let t = Instant::now();
    let (files, original, brotli) = oxact_bundle::precompress_dir(&dist.join("client"))?;
    let compress_ms = t.elapsed().as_millis();

    let kb = |bytes: u64| bytes as f64 / 1024.0;
    println!(
        "  bundle de servidor  {:>9.1} KB",
        kb(std::fs::metadata(&bundle)?.len())
    );
    println!(
        "  snapshot do V8      {:>9.1} KB  ({snapshot_ms} ms)",
        kb(std::fs::metadata(&snapshot)?.len())
    );
    println!(
        "  cliente             {:>9.1} KB → {:.1} KB em brotli ({files} arquivos, {compress_ms} ms)",
        kb(original),
        kb(brotli)
    );
    crate::assets::report(&dist, assets.analyze, assets.strict_budgets)?;

    // SSG: o próprio snapshot renderiza as rotas estáticas (ou o site todo,
    // com --static). Antes do executável, que leva o HTML junto.
    let export = assets.static_dir.as_ref().map(|dir| {
        if dir.is_absolute() {
            dir.clone()
        } else {
            std::env::current_dir().unwrap_or_default().join(dir)
        }
    });
    let warm = match &assets.warm {
        Some(file) => oxact_server::read_warm_file(file)?
            .into_iter()
            .map(|entry| entry.url)
            .collect(),
        None => Vec::new(),
    };
    let report = tokio::runtime::Runtime::new()?.block_on(oxact_server::prerender(
        &dist,
        oxact_server::PrerenderOptions {
            export: export.clone(),
            database_url: std::env::var("DATABASE_URL").ok().filter(|v| !v.is_empty()),
            allow_net: std::env::var("OXACT_ALLOW_NET")
                .map(|v| {
                    v.split(',')
                        .map(str::trim)
                        .filter(|h| !h.is_empty())
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
            warm,
        },
    ))?;
    match &export {
        None => println!(
            "  páginas estáticas   {:>5}     {:.1} KB → {:.1} KB em brotli ({} ms)",
            report.pages,
            kb(report.bytes),
            kb(report.brotli),
            report.ms
        ),
        Some(dir) => println!(
            "  site estático       {:>5} páginas + {} arquivos, {:.1} KB de HTML ({} ms)  {}",
            report.pages,
            report.files,
            kb(report.bytes),
            report.ms,
            dir.display()
        ),
    }
    if !report.skipped.is_empty() {
        // Só os caminhos; o motivo de cada um com OXACT_SSG_VERBOSE=1.
        let routes: Vec<&str> = report
            .skipped
            .iter()
            .map(|s| s.split_once(": ").map_or(s.as_str(), |(route, _)| route))
            .collect();
        println!("    dinâmicas ({}): {}", routes.len(), routes.join(", "));
        if std::env::var_os("OXACT_SSG_VERBOSE").is_some() {
            for skipped in &report.skipped {
                println!("      {skipped}");
            }
        }
    }
    if report.ppr > 0 {
        println!(
            "  shells de PPR       {:>5}     conferidos (completam sem a requisição)",
            report.ppr
        );
    }
    for warning in &report.warnings {
        println!("    aviso: {warning}");
    }

    let mut executable = None;
    if let Some(out) = binary {
        let runtime = tokio::runtime::Runtime::new()?;
        let app_bundle = runtime.block_on(oxact_server::load_dist(&dist))?;
        let size = oxact_bundle::write_executable(&std::env::current_exe()?, out, &app_bundle)?;
        println!(
            "  executável          {:>9.1} MB  {}",
            size as f64 / 1024.0 / 1024.0,
            out.display()
        );
        executable = Some(serde_json::json!({ "path": out.display().to_string(), "bytes": size }));
    }
    let total = started.elapsed();
    println!("  pronto em {:.1} s", total.as_secs_f64());

    // O resumo para o MCP do `oxact dev` (`get_build_report`).
    let summary = serde_json::json!({
        "finishedAt": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs()),
        "totalMs": total.as_millis() as u64,
        "serverBundleBytes": std::fs::metadata(&bundle)?.len(),
        "snapshot": { "bytes": std::fs::metadata(&snapshot)?.len(), "ms": snapshot_ms as u64 },
        "client": { "files": files, "bytes": original, "brotliBytes": brotli, "ms": compress_ms as u64 },
        "prerender": {
            "pages": report.pages,
            "files": report.files,
            "bytes": report.bytes,
            "brotliBytes": report.brotli,
            "ms": report.ms as u64,
            "dynamic": report.skipped,
            "warnings": report.warnings,
            "static": export.as_ref().map(|d| d.display().to_string()),
        },
        "executable": executable,
        "analyze": assets.analyze.then(|| dist.join("analyze.html").display().to_string()),
    });
    std::fs::write(
        dist.join("build-report.json"),
        serde_json::to_vec_pretty(&summary)?,
    )?;
    Ok(())
}
