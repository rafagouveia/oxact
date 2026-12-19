//! `oxact dev` (ADR-0004).
//!
//! O Vite roda como processo filho só para transformar módulos e cuidar do HMR
//! do navegador. O SSR continua no V8 deste processo: o isolate busca os
//! módulos no Vite e reavalia apenas o que mudou.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use oxact_runtime::{DevSource, Limits, PoolOptions, RenderPool, ServerSource};
use tokio::process::{Child, Command};

use crate::actions::Actions;
use crate::{App, SecurityConfig, connect_database, listen, security, shutdown_signal};

const VITE_READY_TIMEOUT: Duration = Duration::from_secs(30);

pub struct DevConfig {
    /// Pasta da aplicação (onde ficam `package.json` e `vite.config.ts`).
    pub app_dir: PathBuf,
    pub addr: SocketAddr,
    /// Porta interna do Vite.
    pub vite_port: u16,
    /// Entry de cliente, relativo à raiz do Vite (ex.: `/src/entry-client.ts`).
    pub client_entry: String,
    /// Entry de servidor, relativo à raiz do Vite (ex.: `/src/entry-server.ts`).
    pub server_entry: String,
    /// Hosts liberados para o `fetch` do servidor (ADR-0007).
    pub allow_net: Vec<String>,
    pub security: SecurityConfig,
    /// `postgres://`, `sqlite:` ou `mysql://` (ADR-0007).
    pub database_url: Option<String>,
    /// Proxies e headers de segurança. Em dev a CSP fica sempre desligada (o
    /// Vite injeta scripts e fala com o navegador por outra porta) e o HTML
    /// sai sem compressão (o Vite também não comprime).
    pub http: crate::options::HttpOptions,
    /// Campos de `http` que vieram de flag ou variável de ambiente: vencem a
    /// seção `server` do `oxact.config.ts`.
    pub http_explicit: crate::options::ExplicitHttp,
}

pub async fn dev(mut config: DevConfig) -> anyhow::Result<()> {
    config.app_dir = config
        .app_dir
        .canonicalize()
        .with_context(|| format!("pasta da aplicação {}", config.app_dir.display()))?;
    let vite_origin = format!("http://127.0.0.1:{}", config.vite_port);
    let mut vite = spawn_vite(&config, &vite_origin)?;
    let module_runner = wait_for_vite(&vite_origin, &mut vite).await?;

    let source = ServerSource::Dev(DevSource {
        vite_origin: vite_origin.clone(),
        module_runner,
        entry: config.server_entry.clone(),
    });
    // A config do app (só o `allowNet` é lido aqui; o resto, a cada requisição).
    let client = reqwest::Client::new();
    let config_url = format!("{vite_origin}/__oxact/config");
    let mut allow_net = config.allow_net.clone();
    let mut http = config.http.clone();
    if let Ok(response) = client.get(&config_url).send().await
        && response.status().is_success()
        && let Ok(text) = response.text().await
    {
        match crate::config::AppConfig::from_json(&text) {
            Ok(app_config) => {
                allow_net.extend(app_config.allow_net.iter().cloned());
                // A seção `server` vale na partida (mudá-la pede reiniciar o dev).
                app_config.apply_server_options(&mut http, &config.http_explicit)?;
            }
            Err(error) => {
                tracing::error!(error = format!("{error:#}"), "oxact.config inválido")
            }
        }
    }
    let image_allow_net = allow_net.clone();
    let database = connect_database(config.database_url.as_deref(), 1).await?;
    // Um isolate basta em dev e evita reavaliar a mesma mudança várias vezes.
    let pool = tokio::task::spawn_blocking(move || {
        RenderPool::start(
            source,
            PoolOptions {
                workers: 1,
                limits: Limits::default(),
                allow_net,
                database,
                cache: None,
            },
        )
    })
    .await??;

    let app = Arc::new(App {
        pool,
        bootstrap_modules: vec![
            format!("{vite_origin}/@vite/client"),
            format!("{vite_origin}{}", config.client_entry),
        ],
        // Em dev as actions mudam com o HMR: o manifest é lido a cada chamada.
        actions: Actions::Live,
        security: security(config.security)?,
        // Em dev a página é sempre renderizada de novo.
        isr: None,
        // PPR em dev: prerender e resume a cada requisição, nada guardado.
        ppr: Some(crate::ppr::Ppr::new(true)),
        warm: None,
        // Em dev o Vite serve os arquivos do cliente; `public/` vem do disco.
        static_files: oxact_bundle::StaticFiles::default(),
        edge: crate::edge::Edge {
            config: crate::edge::ConfigSource::Dev {
                url: config_url,
                client,
                last: std::sync::Mutex::new(None),
            },
            manifest: crate::edge::ManifestSource::Live,
            public_dir: Some(config.app_dir.join("public")),
        },
        // Em dev, sem CSP (o Vite injeta scripts e fala por WebSocket com
        // outra porta) e sem compressão.
        headers: crate::options::PreparedHeaders::new(&http.headers)?.without_csp(),
        options: crate::options::HttpOptions {
            compression: crate::options::Compression {
                enabled: false,
                ..http.compression
            },
            ..http
        },
        images: crate::images::dev(&vite_origin, &image_allow_net).await,
        // MCP do dev (`/_oxact/mcp`): rotas, erros, logs, cache, config.
        dev: Some(crate::mcp::DevInfo {
            app_dir: config.app_dir.clone(),
            vite_origin: vite_origin.clone(),
            client: reqwest::Client::new(),
        }),
        ws: crate::ws::Hub::new(),
        handoff_drain: Default::default(),
    });
    crate::wire_services(&app);
    crate::devtools::enable();
    tracing::info!(
        "MCP para agentes em http://{}/_oxact/mcp (só localhost)",
        config.addr
    );
    listen(config.addr, app, async move {
        tokio::select! {
            () = shutdown_signal() => {}
            status = vite.wait() => tracing::error!(?status, "o Vite encerrou"),
        }
        // `vite` sai de escopo aqui: kill_on_drop encerra o processo filho.
    })
    .await
}

fn spawn_vite(config: &DevConfig, vite_origin: &str) -> anyhow::Result<Child> {
    let vite_bin = config.app_dir.join("node_modules/vite/bin/vite.js");
    if !vite_bin.exists() {
        bail!(
            "Vite não encontrado em {}; rode o install da aplicação",
            vite_bin.display()
        );
    }
    Command::new(crate::js_runtime()?)
        .arg(&vite_bin)
        .args(["--host", "127.0.0.1", "--strictPort", "--port"])
        .arg(config.vite_port.to_string())
        .current_dir(&config.app_dir)
        .env("OXACT_DEV_ORIGIN", vite_origin)
        // O plugin usa o próprio binário para ler imagens (LQIP, dimensões).
        .env("OXACT_BIN", std::env::current_exe()?)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("iniciando o Vite")
}

/// Espera o plugin do Vite responder e devolve o código do module runner.
async fn wait_for_vite(origin: &str, vite: &mut Child) -> anyhow::Result<String> {
    let url = format!("{origin}/__oxact/module-runner.js");
    let client = reqwest::Client::new();
    let started = Instant::now();
    loop {
        if let Some(status) = vite.try_wait()? {
            bail!("o Vite encerrou ao iniciar ({status})");
        }
        if let Ok(response) = client.get(&url).send().await {
            if response.status().is_success() {
                return Ok(response.text().await?);
            }
            bail!(
                "o Vite respondeu {} em {url}: o plugin @oxact/vite está na config?",
                response.status()
            );
        }
        if started.elapsed() > VITE_READY_TIMEOUT {
            bail!("o Vite não respondeu em {}s", VITE_READY_TIMEOUT.as_secs());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
