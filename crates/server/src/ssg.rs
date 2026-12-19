//! SSG: `oxact build` pré-renderiza as rotas estáticas com o próprio
//! snapshot do app, e `oxact build --static <dir>` exporta um site
//! estático (como o `output: 'export'` do Next).
//!
//! - Build normal: as rotas que podem sair do cache (`cache`, `dynamic =
//!   "force-static"` e as URLs de `generateStaticParams`, ver
//!   `packages/server/src/static.ts`). O HTML já comprimido vai para
//!   `dist/server/prerender/` e para o executável; no boot, entra no ISR
//!   ([`warm`]) e o primeiro acesso já é um HIT.
//! - `--static`: todas as páginas, os arquivos de metadata e os assets do
//!   cliente numa pasta. Falha, com a lista, se algo exige servidor.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use bytes::{Bytes, BytesMut};
use futures::StreamExt;
use oxact_bundle::{PageMeta, Prerendered};
use oxact_runtime::cache::CachedPage;
use oxact_runtime::{Limits, Output, PoolOptions, RenderInput, RenderPool, ServerSource};
use serde::Deserialize;
use serde_json::json;

use crate::App;
use crate::config::AppConfig;

/// Opções do pré-render.
pub struct PrerenderOptions {
    /// `Some`: exporta um site estático nesta pasta (`--static`).
    pub export: Option<PathBuf>,
    /// Banco para os loaders do build (`DATABASE_URL`), se houver.
    pub database_url: Option<String>,
    /// Hosts liberados para o `fetch` dos loaders (`OXACT_ALLOW_NET`).
    pub allow_net: Vec<String>,
    /// `--warm warm.json`: URLs a mais (as mais acessadas em produção). As
    /// cacheáveis entram no executável como as do SSG; as outras ficam de fora.
    pub warm: Vec<String>,
}

/// O que o pré-render fez, para o relatório do build.
#[derive(Debug, Default)]
pub struct PrerenderReport {
    pub pages: usize,
    pub files: usize,
    pub bytes: u64,
    pub brotli: u64,
    pub skipped: Vec<String>,
    pub warnings: Vec<String>,
    /// Shells de PPR conferidos (o build falha se algum não completa).
    pub ppr: usize,
    pub ms: u128,
}

#[derive(Debug, Deserialize)]
struct Planned {
    path: String,
    route: String,
}

#[derive(Debug, Deserialize)]
struct Skipped {
    route: String,
    reason: String,
}

#[derive(Debug, Deserialize)]
struct Plan {
    pages: Vec<Planned>,
    /// Rotas com PPR (ADR-0017): o shell é conferido no build.
    #[serde(default)]
    ppr: Vec<Planned>,
    files: Vec<Planned>,
    skipped: Vec<Skipped>,
    blockers: Vec<String>,
    /// Modo RSC (ADR-0014): o Flight de cada página também é pré-renderizado.
    #[serde(default)]
    rsc: bool,
}

/// O resultado de renderizar uma URL no build.
struct Rendered {
    status: u16,
    headers: Vec<(String, String)>,
    body: Bytes,
}

async fn render(pool: &RenderPool, input: RenderInput) -> Result<Rendered, String> {
    let mut stream = pool.render(input).await.map_err(|e| e.to_string())?;
    let mut status = 200;
    let mut headers = Vec::new();
    let mut body = BytesMut::new();
    while let Some(output) = stream.next().await {
        match output.map_err(|e| e.0)? {
            Output::Head(head) => {
                status = head.status;
                headers = head.headers;
            }
            Output::Chunk(chunk) => body.extend_from_slice(&chunk),
        }
    }
    Ok(Rendered {
        status,
        headers,
        body: body.freeze(),
    })
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(n, _)| n == name)
        .map(|(_, v)| v.as_str())
}

/// Leu `headers()`, `cookies()` ou chamou `connection()`: é por requisição.
fn is_dynamic(headers: &[(String, String)]) -> bool {
    header(headers, "cache-control").is_some_and(|v| v.contains("private"))
}

/// Pré-renderiza o app de `dist`. No build normal grava em
/// `dist/server/prerender/`; com `export`, escreve o site estático.
pub async fn prerender(dist: &Path, options: PrerenderOptions) -> anyhow::Result<PrerenderReport> {
    let started = Instant::now();
    let bundle = crate::prod::load_dist(dist).await?;
    let config = match bundle.config.as_deref() {
        Some(text) => AppConfig::from_json(text).context("oxact.json")?,
        None => AppConfig::default(),
    };
    let source = match bundle.snapshot.clone() {
        Some(snapshot) => ServerSource::Snapshot(snapshot.to_vec().into()),
        None => ServerSource::Bundle(bundle.server_bundle.clone()),
    };
    let workers = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
    let database = crate::connect_database(options.database_url.as_deref(), workers).await?;
    let mut allow_net = options.allow_net.clone();
    allow_net.extend(config.allow_net.iter().cloned());
    let pool = tokio::task::spawn_blocking(move || {
        RenderPool::start(
            source,
            PoolOptions {
                workers,
                limits: Limits::default(),
                allow_net,
                database,
                cache: None,
            },
        )
    })
    .await??;

    let exporting = options.export.is_some();
    let plan = match pool
        .invoke("oxact:static-paths", json!({ "export": exporting }))
        .await
    {
        Ok(value) => serde_json::from_value::<Plan>(value).context("plano do pré-render")?,
        // Bundle de antes do SSG (ex.: `--skip-vite` com um dist antigo).
        Err(error) if !exporting && error.0.contains("invoke desconhecido") => {
            return Ok(PrerenderReport {
                warnings: vec!["bundle sem SSG (rode o build com o Vite)".into()],
                ..PrerenderReport::default()
            });
        }
        Err(error) => bail!("listando as rotas estáticas: {}", first_line(&error.0)),
    };
    if exporting {
        let mut blockers = plan.blockers.clone();
        if config.has_rules() {
            blockers
                .push("oxact.config: redirects, rewrites ou headers precisam do servidor".into());
        }
        if !blockers.is_empty() {
            bail!(
                "o app precisa de servidor; `--static` não consegue exportar:\n  - {}",
                blockers.join("\n  - ")
            );
        }
    }

    // PPR: o shell de cada rota precisa completar sem a requisição. Um
    // trecho fora de <Suspense> que lê a sessão ou os headers é erro de build.
    let mut ppr_warnings = Vec::new();
    let ppr = if exporting {
        0
    } else {
        check_shells(&pool, &plan.ppr, &bundle.client_entry, &mut ppr_warnings).await?
    };
    let mut plan = plan;
    if !exporting {
        // `--warm`: as URLs mais acessadas também, se forem cacheáveis.
        let mut seen: std::collections::HashSet<String> =
            plan.pages.iter().map(|p| p.path.clone()).collect();
        for path in &options.warm {
            if plan.ppr.iter().any(|p| &p.path == path) || !seen.insert(path.clone()) {
                continue;
            }
            plan.pages.push(Planned {
                path: path.clone(),
                route: "warm.json".into(),
            });
        }
    }
    let mut report = PrerenderReport {
        ppr,
        warnings: ppr_warnings,
        skipped: plan
            .skipped
            .iter()
            .map(|s| format!("{}: {}", s.route, s.reason))
            .collect(),
        ..PrerenderReport::default()
    };
    let client_entry = bundle.client_entry.clone();
    let rsc = plan.rsc;
    if rsc && exporting {
        report.warnings.push(
            "modo RSC: no site estático não há /_oxact/rsc; a navegação no cliente recarrega a página".into(),
        );
    }
    let compress_slots = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .max(workers * 2);
    let renders = futures::stream::iter(plan.pages.iter().map(|page| {
        let pool = pool.clone();
        let client_entry = client_entry.clone();
        async move {
            // Build normal: um nonce por página (a CSP do servidor o repete).
            // Site estático: sem CSP por resposta, sem nonce.
            let nonce = (!exporting).then(oxact_security::nonce);
            let input = RenderInput {
                url: page.path.clone(),
                bootstrap_modules: vec![client_entry],
                nonce: nonce.clone(),
                ..Default::default()
            };
            let result = render(&pool, input).await;
            // Comprime aqui, em paralelo (brotli 11 é o que mais pesa no build).
            let compressed = match &result {
                Ok(rendered) if !exporting && rendered.status == 200 => {
                    let body = rendered.body.clone();
                    tokio::task::spawn_blocking(move || {
                        oxact_bundle::compress(&body, "text/html", 11)
                    })
                    .await
                    .ok()
                }
                _ => None,
            };
            // Modo RSC: o Flight da mesma página, para a navegação no cliente
            // (sem CSP nem nonce: não é HTML).
            let flight = if rsc && !exporting {
                let input = RenderInput {
                    url: page.path.clone(),
                    kind: Some("flight"),
                    ..Default::default()
                };
                Some(render(&pool, input).await)
            } else {
                None
            };
            (page, nonce, result, compressed, flight)
        }
    }))
    .buffer_unordered(compress_slots)
    .collect::<Vec<_>>()
    .await;

    let mut pages = Vec::new();
    let mut prerendered = Vec::new();
    let mut errors = Vec::new();
    for (page, nonce, result, compressed, flight) in renders {
        let what = if page.path == page.route {
            page.path.clone()
        } else {
            format!("{} ({})", page.path, page.route)
        };
        let mut rendered = match result {
            Ok(rendered) => rendered,
            Err(error) => {
                errors.push(format!(
                    "{what}: erro ao renderizar: {}",
                    first_line(&error)
                ));
                continue;
            }
        };
        if is_dynamic(&rendered.headers) {
            errors.push(format!(
                "{what}: lê headers(), cookies() ou connection() (é por requisição)"
            ));
            continue;
        }
        if rendered.status != 200 {
            let hint = if exporting {
                ""
            } else {
                " (fica de fora; renderizada na primeira requisição)"
            };
            errors.push(format!("{what}: respondeu {}{hint}", rendered.status));
            continue;
        }
        let directive = crate::isr::take_directive(&mut rendered.headers);
        if exporting {
            pages.push((page.path.clone(), rendered.body));
            continue;
        }
        let Some(directive) = directive else {
            report
                .skipped
                .push(format!("{what}: a página não pediu cache"));
            continue;
        };
        let key = crate::isr::canonical_url(&page.path, &directive.query);
        let (brotli, gzip) =
            compressed.unwrap_or_else(|| oxact_bundle::compress(&rendered.body, "text/html", 11));
        report.brotli += brotli.as_ref().map_or(rendered.body.len(), Vec::len) as u64;
        report.bytes += rendered.body.len() as u64;
        report.pages += 1;
        if let Some(entry) = flight.and_then(|f| flight_entry(&what, &key, f, &mut report)) {
            prerendered.push(entry);
        }
        prerendered.push(Prerendered {
            meta: PageMeta {
                url: key,
                status: rendered.status,
                headers: rendered.headers,
                revalidate: directive.revalidate.as_secs_f64(),
                tags: directive.tags.clone(),
                query: directive.query.to_vec(),
                nonce,
                etag: oxact_bundle::etag(&rendered.body),
            },
            identity: rendered.body,
            brotli: brotli.map(Bytes::from),
            gzip: gzip.map(Bytes::from),
        });
    }

    match &options.export {
        None => {
            // Build normal: uma página que não pré-renderiza só fica de fora
            // (ela é renderizada na primeira requisição, como antes).
            report.warnings.extend(errors);
            let dir = dist
                .join("server")
                .join(oxact_bundle::prerender::PRERENDER_DIR);
            oxact_bundle::prerender::write_dir(&dir, &prerendered)?;
        }
        Some(out) => {
            if !errors.is_empty() {
                bail!(
                    "`--static`: estas páginas não viram HTML estático:\n  - {}",
                    errors.join("\n  - ")
                );
            }
            report.pages = pages.len();
            report.files =
                export(&pool, dist, out, &config, &pages, &plan.files, &mut report).await?;
        }
    }
    report.ms = started.elapsed().as_millis();
    Ok(report)
}

/// O Flight pré-renderizado de uma página (modo RSC), com a chave do ISR
/// que a navegação no cliente usa (`/_oxact/rsc` + a URL canônica).
fn flight_entry(
    what: &str,
    key: &str,
    result: Result<Rendered, String>,
    report: &mut PrerenderReport,
) -> Option<Prerendered> {
    let mut rendered = match result {
        Ok(rendered) if rendered.status == 200 => rendered,
        Ok(rendered) => {
            report
                .warnings
                .push(format!("{what}: o Flight respondeu {}", rendered.status));
            return None;
        }
        Err(error) => {
            report
                .warnings
                .push(format!("{what}: erro no Flight: {}", first_line(&error)));
            return None;
        }
    };
    let directive = crate::isr::take_directive(&mut rendered.headers)?;
    rendered
        .headers
        .push(("content-type".to_owned(), crate::FLIGHT_TYPE.to_owned()));
    let (brotli, gzip) = oxact_bundle::compress(&rendered.body, "text/html", 11);
    Some(Prerendered {
        meta: PageMeta {
            url: format!("{}{key}", crate::FLIGHT_PREFIX),
            status: rendered.status,
            headers: rendered.headers,
            revalidate: directive.revalidate.as_secs_f64(),
            tags: directive.tags.clone(),
            query: directive.query.to_vec(),
            nonce: None,
            etag: oxact_bundle::etag(&rendered.body),
        },
        identity: rendered.body,
        brotli: brotli.map(Bytes::from),
        gzip: gzip.map(Bytes::from),
    })
}

/// Pré-renderiza o shell de cada rota com PPR. Um erro do próprio PPR (algo
/// fora de `<Suspense>` lê a requisição, o loader lê headers) falha o build;
/// outro (o banco não existe no build, por exemplo) só vira aviso: o shell é
/// gerado no primeiro acesso.
async fn check_shells(
    pool: &RenderPool,
    pages: &[Planned],
    client_entry: &str,
    warnings: &mut Vec<String>,
) -> anyhow::Result<usize> {
    let results = futures::stream::iter(pages.iter().map(|page| async move {
        let payload = json!({ "url": page.path, "bootstrapModules": [client_entry] });
        (page, pool.invoke("oxact:prerender", payload).await)
    }))
    .buffer_unordered(4)
    .collect::<Vec<_>>()
    .await;
    let mut errors = Vec::new();
    let mut checked = 0;
    for (page, result) in results {
        match result {
            Ok(value) if value["status"] == 200 => checked += 1,
            Ok(value) => warnings.push(format!(
                "{}: o shell do PPR respondeu {} (gerado no primeiro acesso)",
                page.path, value["status"]
            )),
            Err(error) => {
                let message = first_line(&error.0).trim_start_matches("Error: ");
                if message.contains("ADR-0017") {
                    errors.push(format!("{}: {message}", page.path));
                } else {
                    warnings.push(format!(
                        "{}: shell do PPR não conferido no build: {message}",
                        page.path
                    ));
                }
            }
        }
    }
    if !errors.is_empty() {
        bail!(
            "PPR: o shell destas páginas não completa sem a requisição:\n  - {}",
            errors.join("\n  - ")
        );
    }
    Ok(checked)
}

fn first_line(text: &str) -> &str {
    text.lines().next().unwrap_or(text)
}

/// Caminho do arquivo de uma URL no site estático: `/` vira `index.html`;
/// `/sobre`, `sobre.html` (ou `sobre/index.html` com `trailingSlash`).
fn export_path(out: &Path, url: &str, trailing_slash: bool) -> anyhow::Result<PathBuf> {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let mut parts = Vec::new();
    for raw in path.split('/').filter(|p| !p.is_empty()) {
        let part =
            crate::edge::percent_decode(raw).with_context(|| format!("{url}: caminho inválido"))?;
        if part == "." || part == ".." || part.contains(['/', '\\', '\0']) {
            bail!("{url}: caminho inválido para um arquivo");
        }
        parts.push(part);
    }
    let mut file = out.to_path_buf();
    match parts.split_last() {
        None => file.push("index.html"),
        Some((last, dirs)) => {
            for dir in dirs {
                file.push(dir);
            }
            if trailing_slash {
                file.push(last);
                file.push("index.html");
            } else {
                file.push(format!("{last}.html"));
            }
        }
    }
    Ok(file)
}

fn write(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, bytes).with_context(|| format!("gravando {}", path.display()))
}

/// Escreve o site estático. Devolve quantos arquivos (fora as páginas).
async fn export(
    pool: &RenderPool,
    dist: &Path,
    out: &Path,
    config: &AppConfig,
    pages: &[(String, Bytes)],
    files: &[Planned],
    report: &mut PrerenderReport,
) -> anyhow::Result<usize> {
    if out.exists() {
        std::fs::remove_dir_all(out).with_context(|| format!("limpando {}", out.display()))?;
    }
    // Os assets do cliente (sem o manifest do Vite nem as variantes .br/.gz:
    // quem serve o site estático comprime).
    let client = dist.join("client");
    let mut count = 0;
    for asset in oxact_bundle::load_dir(&client)? {
        if asset.path == oxact_assets::MANIFEST_PATH {
            continue;
        }
        write(
            &out.join(asset.path.trim_start_matches('/')),
            &asset.identity,
        )?;
        count += 1;
    }
    let trailing = config.trailing_slash == Some(true);
    let mut optimized_images = Vec::new();
    for (url, body) in pages {
        if body
            .windows(b"/_oxact/image".len())
            .any(|w| w == b"/_oxact/image")
        {
            optimized_images.push(url.clone());
        }
        write(&export_path(out, url, trailing)?, body)?;
        report.bytes += body.len() as u64;
    }
    if !optimized_images.is_empty() {
        report.warnings.push(format!(
            "imagens otimizadas precisam do servidor (/_oxact/image) em {}; use `images: {{ unoptimized: true }}` no oxact.config",
            optimized_images.join(", ")
        ));
    }
    // Arquivos de metadata e route handlers estáticos: o corpo, como está.
    for file in files {
        let input = RenderInput {
            url: file.path.clone(),
            method: Some("GET".into()),
            ..Default::default()
        };
        let rendered = render(pool, input)
            .await
            .map_err(|e| anyhow::anyhow!("{}: {}", file.path, first_line(&e)))?;
        if rendered.status != 200 {
            bail!("{}: respondeu {}", file.path, rendered.status);
        }
        let target = out.join(file.path.trim_start_matches('/'));
        write(&target, &rendered.body)?;
        count += 1;
    }
    // A página de não encontrado (qualquer URL que nenhuma rota casa).
    let not_found = render(
        pool,
        RenderInput {
            url: "/_oxact/404".into(),
            ..Default::default()
        },
    )
    .await
    .map_err(|e| anyhow::anyhow!("404: {}", first_line(&e)))?;
    write(&out.join("404.html"), &not_found.body)?;
    Ok(count + 1)
}

/// Boot: as páginas pré-renderizadas entram no ISR, já comprimidas. O
/// primeiro acesso a cada uma já é um HIT.
pub(crate) fn warm(app: &Arc<App>, pages: Vec<Prerendered>) {
    let Some(isr) = app.isr.as_ref() else { return };
    let count = pages.len();
    for page in pages {
        let meta = page.meta;
        let mut headers = meta.headers;
        // A CSP desta instância, com o nonce que o build pôs nos scripts.
        if let Some(nonce) = &meta.nonce
            && let Some(csp) = app.headers.csp_for(nonce)
        {
            headers.push(csp);
        }
        let revalidate = Duration::from_secs_f64(meta.revalidate.clamp(0.0, 31_536_000.0));
        let query = meta.query;
        isr.seed(
            app.pool.cache(),
            &meta.url,
            query.clone().into(),
            CachedPage {
                status: meta.status,
                headers,
                body: page.identity,
                brotli: page.brotli,
                gzip: page.gzip,
                etag: meta.etag,
                created: Instant::now(),
                revalidate,
                query,
            },
            &meta.tags,
        );
    }
    if count > 0 {
        tracing::info!(pages = count, "páginas pré-renderizadas no ISR");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_paths() {
        let out = Path::new("/out");
        assert_eq!(
            export_path(out, "/", false).unwrap(),
            Path::new("/out/index.html")
        );
        assert_eq!(
            export_path(out, "/sobre", false).unwrap(),
            Path::new("/out/sobre.html")
        );
        assert_eq!(
            export_path(out, "/blog/ol%C3%A1", false).unwrap(),
            Path::new("/out/blog/olá.html")
        );
        assert_eq!(
            export_path(out, "/blog/a", true).unwrap(),
            Path::new("/out/blog/a/index.html")
        );
        assert!(export_path(out, "/a/%2e%2e/b", false).is_err());
        assert!(export_path(out, "/a/x%2Fy", false).is_err());
    }
}
