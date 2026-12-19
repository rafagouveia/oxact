//! Etapas de assets do `oxact build` (Fase 12): variantes das imagens,
//! orçamento por rota e `--analyze`.
//!
//! Os dados vêm do plugin do Vite (`dist/client/.vite/oxact.json`): por
//! rota, os arquivos de JS, CSS, fontes e imagens e o peso de cada módulo.
//! Aqui entram os bytes comprimidos (os `.br` da pré-compressão) e as
//! variantes geradas das imagens.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;
use std::path::Path;

use anyhow::{Context, bail};
use oxact_assets::{BuildManifest, Format, MANIFEST_PATH, variant_path};
use serde::Deserialize;

/// Gera as variantes das imagens usadas com `<Image>`.
pub fn images(app: &Path, dist: &Path) -> anyhow::Result<()> {
    let cache = oxact_assets::build::default_cache_dir(app);
    let report = oxact_assets::build::generate(&dist.join("client"), &cache)
        .context("gerando as variantes das imagens")?;
    if report.images == 0 && report.skipped.is_empty() {
        return Ok(());
    }
    let kb = |b: u64| b as f64 / 1024.0;
    println!(
        "  imagens             {:>9.1} KB → {:.1} KB em AVIF ({} imagens, {} variantes, {} do cache, {} ms)",
        kb(report.original_bytes),
        kb(report.optimized_bytes),
        report.images,
        report.variants,
        report.cached,
        report.ms
    );
    for (url, reason) in &report.skipped {
        println!("    {url}: {reason}");
    }
    Ok(())
}

#[derive(Deserialize)]
struct Report {
    budgets: Budgets,
    routes: Vec<Route>,
    #[serde(default)]
    files: HashMap<String, u64>,
}

#[derive(Deserialize)]
struct Budgets {
    js: u64,
    css: u64,
    fonts: u64,
    images: u64,
    strict: bool,
}

#[derive(Deserialize)]
struct Route {
    path: String,
    #[serde(rename = "autoHydrate")]
    auto_hydrate: Option<bool>,
    reason: Option<String>,
    #[serde(default, rename = "jsPotential")]
    js_potential: bool,
    js: Vec<String>,
    css: Vec<String>,
    fonts: Vec<String>,
    images: Vec<String>,
    modules: Vec<Module>,
}

#[derive(Deserialize)]
struct Module {
    id: String,
    chunk: String,
    bytes: u64,
}

/// Totais de uma rota, em bytes comprimidos (brotli quando vale a pena).
#[derive(Default, Clone, Copy)]
struct Totals {
    js: u64,
    css: u64,
    fonts: u64,
    images: u64,
    images_original: u64,
}

struct Sizes<'a> {
    client: &'a Path,
    report_files: &'a HashMap<String, u64>,
    images: BuildManifest,
}

impl Sizes<'_> {
    /// Estimativa de transferência: o `.br` se existir, senão o arquivo.
    fn wire(&self, url: &str) -> u64 {
        let file = self.client.join(url.trim_start_matches('/'));
        let br = file.with_file_name(format!(
            "{}.br",
            file.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        ));
        std::fs::metadata(&br)
            .or_else(|_| std::fs::metadata(&file))
            .map(|m| m.len())
            .unwrap_or_else(|_| self.report_files.get(url).copied().unwrap_or(0))
    }

    /// Imagem como o navegador recebe: a variante AVIF mais larga até 1920 px
    /// (um desktop comum), ou o original se não houver variantes.
    fn image(&self, url: &str) -> (u64, u64) {
        let original = self.wire(url);
        let Some(&(width, _)) = self.images.images.get(url) else {
            return (original, original);
        };
        let config = &self.images.config;
        let quality = config.qualities.first().copied().unwrap_or(75);
        let format = config.formats.first().copied().unwrap_or(Format::Avif);
        let target = config
            .sizes
            .iter()
            .copied()
            .filter(|&w| w <= 1920)
            .max()
            .unwrap_or(1920)
            .min(width);
        let variant = self
            .client
            .join(variant_path(url, target, quality, format).trim_start_matches('/'));
        let optimized = std::fs::metadata(variant)
            .map(|m| m.len())
            .unwrap_or(original);
        (optimized, original)
    }

    fn totals(&self, route: &Route) -> Totals {
        let sum = |files: &[String]| files.iter().map(|f| self.wire(f)).sum::<u64>();
        let mut totals = Totals {
            js: if route.auto_hydrate == Some(false) {
                0
            } else {
                sum(&route.js)
            },
            css: sum(&route.css),
            fonts: sum(&route.fonts),
            ..Default::default()
        };
        for image in &route.images {
            let (optimized, original) = self.image(image);
            totals.images += optimized;
            totals.images_original += original;
        }
        totals
    }
}

/// Orçamento por rota e, com `analyze`, o relatório (texto e `dist/analyze.html`).
pub fn report(dist: &Path, analyze: bool, strict: bool) -> anyhow::Result<()> {
    let client = dist.join("client");
    let Ok(raw) = std::fs::read(client.join(".vite/oxact.json")) else {
        if analyze {
            bail!(
                "--analyze: dist/client/.vite/oxact.json não existe (o plugin @oxact/vite está na config?)"
            );
        }
        return Ok(());
    };
    let report: Report = serde_json::from_slice(&raw).context("lendo .vite/oxact.json")?;
    let images = std::fs::read(client.join(MANIFEST_PATH.trim_start_matches('/')))
        .ok()
        .and_then(|raw| serde_json::from_slice::<BuildManifest>(&raw).ok())
        .unwrap_or_default();
    let sizes = Sizes {
        client: &client,
        report_files: &report.files,
        images,
    };
    let kb = |b: u64| b as f64 / 1024.0;
    let b = &report.budgets;
    let mut over = Vec::new();
    let totals: Vec<Totals> = report.routes.iter().map(|r| sizes.totals(r)).collect();
    if report.routes.iter().any(|r| r.js_potential) {
        println!("  RSC: orçamento potencial de JS. O Flight decide a hidratação por resposta.");
    }
    for (route, t) in report.routes.iter().zip(&totals) {
        for (name, value, limit) in [
            ("JS", t.js, b.js),
            ("CSS", t.css, b.css),
            ("fontes", t.fonts, b.fonts),
            ("imagens", t.images, b.images),
        ] {
            if value > limit {
                over.push(format!(
                    "{}: {name} {:.1} KB passa do orçamento de {:.0} KB",
                    route.path,
                    kb(value),
                    kb(limit)
                ));
            }
        }
    }
    let without_js = report
        .routes
        .iter()
        .filter(|r| r.auto_hydrate == Some(false))
        .count();
    println!(
        "  rotas               {:>9}    ({without_js} sem JS, {} acima do orçamento)",
        report.routes.len(),
        over.len()
    );
    for line in &over {
        println!("    aviso: {line}");
    }

    if analyze {
        print_analysis(&report, &totals);
        let html = analysis_html(&report, &totals);
        let out = dist.join("analyze.html");
        std::fs::write(&out, html)?;
        println!("  relatório           {}", out.display());
    }
    if !over.is_empty() && (strict || b.strict) {
        bail!(
            "{} rota(s) acima do orçamento (--strict-budgets)",
            over.len()
        );
    }
    Ok(())
}

fn print_analysis(report: &Report, totals: &[Totals]) {
    let kb = |b: u64| b as f64 / 1024.0;
    println!();
    println!(
        "  {:<28} {:>9} {:>9} {:>9} {:>11}  hidrata",
        "rota (KB em brotli)", "JS", "CSS", "fontes", "imagens"
    );
    for (route, t) in report.routes.iter().zip(totals) {
        let hydrate = match route.auto_hydrate {
            Some(false) => "não".to_owned(),
            Some(true) => format!("sim ({})", route.reason.as_deref().unwrap_or("")),
            None => route.reason.as_deref().unwrap_or("sim").to_owned(),
        };
        println!(
            "  {:<28} {:>9.1} {:>9.1} {:>9.1} {:>11.1}  {hydrate}",
            route.path,
            kb(t.js),
            kb(t.css),
            kb(t.fonts),
            kb(t.images)
        );
    }
    println!();
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn analysis_html(report: &Report, totals: &[Totals]) -> String {
    let kb = |b: u64| format!("{:.1}", b as f64 / 1024.0);
    let mut html = String::from(
        "<!doctype html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\"><title>oxact build --analyze</title>\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>\
         body{font:14px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:72rem;padding:0 1rem;color:#1b1b1b;background:#fff}\
         table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}th,td{padding:.25rem .5rem;border-bottom:1px solid #ddd;text-align:left}\
         td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}details{margin:.5rem 0}summary{cursor:pointer;font-weight:600}\
         .bar{background:#4f7cff;height:.5rem;border-radius:2px}code{font-size:12px}\
         @media (prefers-color-scheme: dark){body{background:#141414;color:#e8e8e8}th,td{border-color:#333}}\
         </style></head><body><h1>Peso por rota</h1><p>Estimativa de transferência (brotli quando vale a pena). Imagens: a variante AVIF até 1920 px.</p>\
         <table><caption>Orçamento por rota</caption><tr><th scope=col>Rota</th><th scope=col class=n>JS</th><th scope=col class=n>CSS</th><th scope=col class=n>Fontes</th><th scope=col class=n>Imagens</th><th scope=col class=n>Originais</th><th scope=col>Hidrata</th></tr>",
    );
    for (route, t) in report.routes.iter().zip(totals) {
        let hydrate = match route.auto_hydrate {
            Some(false) => "não (sem JS)".to_owned(),
            Some(true) => format!("sim: {}", route.reason.as_deref().unwrap_or("")),
            None => route.reason.as_deref().unwrap_or("sim").to_owned(),
        };
        let _ = write!(
            html,
            "<tr><th scope=row><code>{}</code></th><td class=n>{}</td><td class=n>{}</td><td class=n>{}</td><td class=n>{}</td><td class=n>{}</td><td>{}</td></tr>",
            escape(&route.path),
            kb(t.js),
            kb(t.css),
            kb(t.fonts),
            kb(t.images),
            kb(t.images_original),
            escape(&hydrate)
        );
    }
    html.push_str("</table><h2>Módulos de cada rota</h2><p>Estimativa do bundler por módulo, antes da minificação. Não some como bytes transferidos.</p>");
    for route in &report.routes {
        let mut by_chunk: BTreeMap<&str, Vec<&Module>> = BTreeMap::new();
        for module in &route.modules {
            by_chunk.entry(&module.chunk).or_default().push(module);
        }
        let max = route
            .modules
            .iter()
            .map(|m| m.bytes)
            .max()
            .unwrap_or(1)
            .max(1);
        let _ = write!(
            html,
            "<details><summary><code>{}</code></summary><table>",
            escape(&route.path)
        );
        let mut modules: Vec<&Module> = route.modules.iter().collect();
        modules.sort_by_key(|m| std::cmp::Reverse(m.bytes));
        for module in modules {
            let _ = write!(
                html,
                "<tr><th scope=row><code>{}</code></th><td><code>{}</code></td><td class=n>{}</td><td style=\"width:30%\"><div class=bar style=\"width:{}%\"></div></td></tr>",
                escape(&module.id),
                escape(&module.chunk),
                kb(module.bytes),
                module.bytes * 100 / max
            );
        }
        let assets = [
            ("CSS", &route.css),
            ("Fontes", &route.fonts),
            ("Imagens", &route.images),
        ];
        for (label, list) in assets {
            for file in list {
                let _ = write!(
                    html,
                    "<tr><td colspan=2><code>{}</code> ({label})</td><td class=n>{}</td><td></td></tr>",
                    escape(file),
                    kb(report.files.get(file).copied().unwrap_or(0))
                );
            }
        }
        html.push_str("</table></details>");
    }
    html.push_str("</body></html>\n");
    html
}

/// `oxact __image-meta <arquivo>`: dimensões e LQIP para o plugin do Vite.
pub fn image_meta(file: &Path) -> anyhow::Result<()> {
    let bytes = std::fs::read(file).with_context(|| format!("lendo {}", file.display()))?;
    println!("{}", oxact_assets::build::meta(&bytes));
    Ok(())
}
