//! `oxact start`: serve um build de produção, de `dist/` ou embutido no
//! próprio executável (`oxact build --binary`).

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, bail};
use oxact_bundle::{AppBundle, StaticFiles};
use oxact_runtime::{Limits, PoolOptions, RenderPool, ServerSource};

use crate::actions::{Actions, load_manifest};
use crate::config::AppConfig;
use crate::edge::{ConfigSource, Edge, ManifestSource};
use crate::options::{HttpOptions, PreparedHeaders};
use crate::{App, SecurityConfig, connect_database, security, shutdown_signal};

/// De onde vem o app.
pub enum AppSource {
    /// Pasta `dist/` gerada por `oxact build` (ou pelo Vite).
    Dist(PathBuf),
    /// App anexado ao executável.
    Embedded(AppBundle),
}

pub struct ServerConfig {
    pub source: AppSource,
    pub addr: SocketAddr,
    /// Quantidade de isolates V8.
    pub workers: usize,
    /// Hosts liberados para o `fetch` do servidor (ADR-0007).
    pub allow_net: Vec<String>,
    pub security: SecurityConfig,
    /// `postgres://`, `sqlite:` ou `mysql://` (ADR-0007).
    pub database_url: Option<String>,
    /// HTTP na thread de cada isolate em vez de um servidor HTTP separado.
    /// Melhor com poucas CPUs (ver `inline_http`).
    pub http_on_isolates: bool,
    /// Proxies confiáveis, compressão, headers de segurança e rate limit.
    pub http: HttpOptions,
    /// Campos de `http` que vieram de flag ou variável de ambiente: vencem a
    /// seção `server` do `oxact.config.ts`.
    pub http_explicit: crate::options::ExplicitHttp,
    /// Tarefas de `app/cron/` (Fase 15).
    pub cron: crate::cron::CronOptions,
    /// Restart sem downtime (`--handoff`); só em Unix.
    pub handoff: Option<crate::handoff::HandoffOptions>,
    /// Onde fica o cache compartilhado (memória, Redis ou disco).
    pub cache: crate::cache_store::CacheOptions,
}

/// Lê o app de `dist/`: bundle, snapshot (se houver), entry e assets.
pub async fn load_dist(dist: &Path) -> anyhow::Result<AppBundle> {
    let bundle_path = dist.join("server/entry.js");
    let server_bundle = tokio::fs::read_to_string(&bundle_path)
        .await
        .with_context(|| format!("lendo {}", bundle_path.display()))?;
    let snapshot = tokio::fs::read(dist.join("server/snapshot.bin"))
        .await
        .ok()
        .map(Into::into);
    // A config avaliada no build (ADR-0015); builds antigos não têm.
    let config = tokio::fs::read_to_string(dist.join("server/oxact.json"))
        .await
        .ok();
    let client = dist.join("client");
    let client_entry = client_entry(&client).await?;
    let assets = tokio::task::spawn_blocking(move || oxact_bundle::load_dir(&client)).await??;
    // Páginas do SSG (builds sem SSG não têm a pasta).
    let prerender = dist
        .join("server")
        .join(oxact_bundle::prerender::PRERENDER_DIR);
    let prerendered =
        tokio::task::spawn_blocking(move || oxact_bundle::prerender::read_dir(&prerender))
            .await??;
    Ok(AppBundle {
        server_bundle,
        snapshot,
        client_entry,
        assets,
        config,
        prerendered,
    })
}

pub async fn serve(config: ServerConfig) -> anyhow::Result<()> {
    if cfg!(windows) && config.http_on_isolates {
        anyhow::bail!(
            "HTTP no isolate não está disponível no Windows. Use --http shared ou --http auto."
        );
    }
    let bundle = match config.source {
        AppSource::Dist(dist) => load_dist(&dist).await?,
        AppSource::Embedded(bundle) => bundle,
    };
    let source = match bundle.snapshot.clone() {
        Some(snapshot) => ServerSource::Snapshot(snapshot.to_vec().into()),
        None => ServerSource::Bundle(bundle.server_bundle.clone()),
    };
    let from_snapshot = matches!(source, ServerSource::Snapshot(_));
    let app_config = match bundle.config.as_deref() {
        Some(text) => AppConfig::from_json(text).context("oxact.json")?,
        None => AppConfig::default(),
    };
    let mut allow_net = config.allow_net.clone();
    allow_net.extend(app_config.allow_net.iter().cloned());
    let image_allow_net = allow_net.clone();
    // A seção `server` da config preenche as opções HTTP; flags e variáveis
    // de ambiente vencem (ver `ExplicitHttp`).
    let mut http = config.http;
    app_config.apply_server_options(&mut http, &config.http_explicit)?;
    // Aquecimento guiado pelo tráfego (`server.warm`, Fase 15).
    let warm = crate::warm::WarmOptions::from_config(app_config.server.other.get("warm"))?;

    let database = connect_database(config.database_url.as_deref(), config.workers).await?;
    // A versão do app: o HTML guardado no L2 (disco, Redis) só vale para ela.
    let build =
        oxact_bundle::etag(format!("{}\n{}", bundle.client_entry, bundle.server_bundle).as_bytes())
            .trim_matches('"')
            .to_owned();
    let cache = crate::cache_store::build(&config.cache, &app_config.cache, &build).await?;
    let options = PoolOptions {
        workers: config.workers,
        limits: Limits::default(),
        allow_net,
        database,
        cache: Some(cache),
    };
    let started = Instant::now();
    let pool = tokio::task::spawn_blocking(move || RenderPool::start(source, options)).await??;
    tracing::info!(
        snapshot = from_snapshot,
        ms = started.elapsed().as_millis() as u64,
        "isolates iniciados"
    );

    let manifest = load_manifest(&pool).await?;
    let routes = crate::edge::load_manifest(&pool).await?;
    tracing::info!(
        actions = manifest.len(),
        assets = bundle.assets.len(),
        "app carregado"
    );
    let edge = Edge {
        config: ConfigSource::Static(Arc::new(app_config)),
        manifest: ManifestSource::Cached(Arc::new(routes)),
        public_dir: None,
    };
    let mut security = security(config.security)?;
    // Com Redis (ou disco), a lista de revogação vai para o cache
    // compartilhado: vale entre réplicas e sobrevive a restart.
    if let Some(shared) =
        crate::replicas::revocations(pool.cache(), security.session_ttl_secs).await
    {
        security.revocations = shared;
    }
    let isolates = pool.clone();
    // O otimizador usa a mesma allowlist do `fetch` (flag + `allowNet` da config).
    let (assets, images) = crate::images::production(bundle.assets, &image_allow_net);
    let prerendered = bundle.prerendered;
    let app = app_with_warm(
        pool,
        vec![bundle.client_entry],
        StaticFiles::new(assets),
        manifest,
        security,
        http,
        edge,
        images,
        warm,
    )?;
    // Rotas com ISR que o cache restaurado (disco) ou compartilhado (Redis)
    // já conhecia; depois o SSG: o HTML do build entra no ISR antes da
    // primeira requisição, mas não por cima de uma página do mesmo build
    // que voltou do disco (ela é mais nova).
    crate::cache_store::connect_isr(&app);
    crate::replicas::connect_ws(&app.ws, app.pool.cache()).await;
    crate::ssg::warm(&app, prerendered);
    let access_log = app.options.access_log;
    let served = run(
        app,
        isolates,
        config.addr,
        config.http_on_isolates,
        config.cron,
        config.handoff,
    )
    .await;
    if access_log {
        tokio::task::spawn_blocking(crate::observe::flush_access_log).await?;
    }
    served
}

/// Prazo para os WebSockets fecharem no encerramento.
const WS_DRAIN: std::time::Duration = std::time::Duration::from_secs(5);
/// Prazo para as tarefas de cron em andamento no encerramento.
const CRON_DRAIN: std::time::Duration = std::time::Duration::from_secs(30);

/// Sockets (novos ou herdados de um handoff), cron e encerramento.
async fn run(
    app: Arc<App>,
    isolates: RenderPool,
    addr: SocketAddr,
    http_on_isolates: bool,
    cron: crate::cron::CronOptions,
    handoff: Option<crate::handoff::HandoffOptions>,
) -> anyhow::Result<()> {
    let hub = Arc::clone(&app.ws);
    let lifecycle = Arc::clone(&app);
    let counted = Arc::clone(&app);
    let revocations = Arc::clone(&app.security.revocations);
    let inline = http_on_isolates && crate::inline_http::supported(isolates.size());

    let scheduler = if cron.enabled {
        let tasks = crate::cron::load(&app.pool).await?;
        let lock = crate::cron::lock_for(&cron, app.pool.cache()).await?;
        (!tasks.is_empty())
            .then(|| -> anyhow::Result<_> {
                Ok(Arc::new(crate::cron::Scheduler::start(
                    app.pool.clone(),
                    tasks,
                    lock,
                )))
            })
            .transpose()?
    } else {
        None
    };

    // Handoff: os sockets da instância no ar, se houver uma.
    let started = Instant::now();
    let inherited = match handoff.as_ref().filter(|h| h.take_over) {
        Some(options) => {
            let span = crate::observe::root("handoff.take_over", &addr.to_string());
            let inherited = span.in_scope(|| crate::handoff::take_over(&options.socket, addr));
            match &inherited {
                Ok(Some(_)) => crate::observe::outcome(&span, "inherited", None),
                Ok(None) => crate::observe::outcome(&span, "fresh", None),
                Err(error) => crate::observe::outcome(&span, "failed", Some(&format!("{error:#}"))),
            }
            let inherited = inherited?;
            if inherited.is_none() {
                tracing::info!(
                    socket = %options.socket.display(),
                    "handoff: nenhuma instância no ar; subindo do zero"
                );
            }
            inherited
        }
        None => None,
    };
    // As URLs quentes vêm da instância anterior (mais novas que o arquivo).
    let hot = inherited.as_ref().map(|i| i.warm.clone());
    let (listeners, inherited) = match inherited {
        Some(mut inherited) => {
            revocations.restore(std::mem::take(&mut inherited.revocations));
            (std::mem::take(&mut inherited.listeners), Some(inherited))
        }
        None if inline => (crate::inline_http::bind(addr, isolates.size())?, None),
        None => {
            let listener =
                std::net::TcpListener::bind(addr).with_context(|| format!("abrindo {addr}"))?;
            listener.set_nonblocking(true)?;
            (vec![listener], None)
        }
    };
    let copies = listeners
        .iter()
        .map(std::net::TcpListener::try_clone)
        .collect::<std::io::Result<Vec<_>>>()?;

    // Aquecimento (`server.warm`) antes de aceitar: num handoff, a antiga
    // segue atendendo nos mesmos sockets até o "pronto" desta.
    crate::warm::start(&app, hot).await;

    // Para no SIGTERM ou quando uma instância nova assume.
    let (handed_off, mut handoff_rx) = tokio::sync::watch::channel(false);
    let stop_scheduler = scheduler.clone();
    let stop = async move {
        tokio::select! {
            () = shutdown_signal() => {}
            _ = handoff_rx.wait_for(|done| *done) => {}
        }
        // Nada de horário novo durante a drenagem.
        if let Some(scheduler) = &stop_scheduler {
            scheduler.halt();
        }
    };
    let server = if inline {
        tokio::spawn(
            async move { crate::inline_http::serve_on(listeners, &isolates, app, stop).await },
        )
    } else {
        drop(isolates);
        tokio::spawn(crate::serve_on(listeners, app, stop))
    };

    // Os sockets já estão em escuta: o que chegar fica na fila até o accept.
    if let Some(inherited) = inherited {
        let previous = inherited.previous_pid;
        inherited.ready(revocations.as_ref())?;
        tracing::info!(
            anterior = previous,
            ms = started.elapsed().as_millis() as u64,
            "handoff concluído: esta instância assumiu os sockets"
        );
    }
    let control = match &handoff {
        Some(options) => Some(crate::handoff::serve(
            &options.socket,
            copies,
            addr,
            Arc::clone(&revocations),
            options.take_over,
            {
                let app = Arc::clone(&counted);
                move || app.warm.as_ref().map(|w| w.hot()).unwrap_or_default()
            },
            move || {
                let span = crate::observe::root("handoff.drain", "");
                crate::observe::outcome(&span, "handed_off", None);
                drop(span);
                lifecycle
                    .handoff_drain
                    .store(true, std::sync::atomic::Ordering::Release);
                // O warm.json fica atualizado também para quem subir sem handoff.
                if let Some(warm) = lifecycle.warm.as_ref()
                    && let Err(error) = warm.save()
                {
                    tracing::warn!(%error, "warm.json não foi gravado no handoff");
                }
                let _ = handed_off.send(true);
            },
        )?),
        None => {
            drop(copies);
            None
        }
    };

    let result = server
        .await
        .unwrap_or_else(|e| Err(anyhow::anyhow!("servidor HTTP: {e}")));
    // Os WebSockets já receberam o 1001 (`Http::serve`); o `close` do JS roda.
    hub.drain(WS_DRAIN).await;
    if let Some(scheduler) = scheduler {
        scheduler.shutdown(CRON_DRAIN).await;
    }
    drop(control);
    // Desligou (SIGTERM, Ctrl+C ou handoff): a contagem até agora vai para o
    // warm.json, para o próximo boot aquecer com ela.
    if let Some(warm) = counted.warm.as_ref()
        && let Err(error) = warm.save()
    {
        tracing::warn!(%error, "warm.json não foi gravado no desligamento");
    }
    result
}

// Monta o `App` campo a campo (cada fase acrescentou uma peça); um struct de
// opções só para isto não ajudaria a leitura.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn app(
    pool: RenderPool,
    bootstrap_modules: Vec<String>,
    static_files: StaticFiles,
    manifest: crate::actions::Manifest,
    security: crate::actions::Security,
    options: HttpOptions,
    edge: Edge,
    images: oxact_assets::ImageService,
) -> anyhow::Result<Arc<App>> {
    app_with_warm(
        pool,
        bootstrap_modules,
        static_files,
        manifest,
        security,
        options,
        edge,
        images,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn app_with_warm(
    pool: RenderPool,
    bootstrap_modules: Vec<String>,
    static_files: StaticFiles,
    manifest: crate::actions::Manifest,
    security: crate::actions::Security,
    options: HttpOptions,
    edge: Edge,
    images: oxact_assets::ImageService,
    warm: Option<crate::warm::WarmOptions>,
) -> anyhow::Result<Arc<App>> {
    let app = Arc::new(App {
        pool,
        bootstrap_modules,
        actions: Actions::Cached(Arc::new(manifest)),
        security,
        isr: Some(crate::isr::Isr::default()),
        ppr: Some(crate::ppr::Ppr::new(false)),
        warm: warm.map(crate::warm::Warm::new),
        static_files,
        headers: PreparedHeaders::new(&options.headers)?,
        options,
        edge,
        images,
        dev: None,
        ws: crate::ws::Hub::new(),
        handoff_drain: Default::default(),
    });
    crate::wire_services(&app);
    Ok(app)
}

/// Lê o manifest do Vite e devolve a URL pública do entry do cliente.
async fn client_entry(client_dir: &Path) -> anyhow::Result<String> {
    #[derive(serde::Deserialize)]
    struct Chunk {
        file: String,
        #[serde(default, rename = "isEntry")]
        is_entry: bool,
    }

    let path = client_dir.join(".vite/manifest.json");
    let raw = tokio::fs::read(&path)
        .await
        .with_context(|| format!("lendo {}", path.display()))?;
    let manifest: std::collections::HashMap<String, Chunk> = serde_json::from_slice(&raw)?;
    let mut entries = manifest.into_values().filter(|chunk| chunk.is_entry);
    match (entries.next(), entries.next()) {
        (Some(entry), None) => Ok(format!("/{}", entry.file)),
        _ => bail!("o manifest do cliente deve ter exatamente um entry"),
    }
}

#[cfg(test)]
mod tests {

    use std::convert::Infallible;

    use axum::body::{Body, to_bytes};
    use axum::http::{Request, StatusCode, header};
    use axum::response::Response;
    use oxact_runtime::{Limits, PoolOptions, RenderPool, ServerSource};
    use serde_json::{Value, json};

    use super::app as build_app;
    use crate::options::{Compression, CspMode, HttpOptions, SecurityHeaders};
    use crate::{SecurityConfig, actions, security};

    const BUNDLE: &str = r#"
        const host = globalThis.__oxact_host;
        const encoder = new TextEncoder();
        let renders = 0;
        globalThis.__oxact_handler = async (id, input) => {
          host.begin(id);
          if (input.url === "/quebra") {
            host.end(id, "segredo interno: senha=123");
            return;
          }
          if (input.kind === "flight") {
            if (input.url === "/vai") {
              host.head(id, 307, [["location", "/destino"]]);
              host.end(id);
              return;
            }
            host.head(id, input.status ?? 200, [["vary", "cookie"]]);
            await host.chunk(id, '0:{"url":"' + input.url + '"}\n');
            host.end(id);
            return;
          }
          if (input.url.startsWith("/grande")) {
            await host.chunk(id, "<html>" + "<p>linha de texto repetida</p>".repeat(200) + "</html>");
            host.end(id);
            return;
          }
          if (input.url.startsWith("/stream")) {
            await host.chunk(id, "<html><p>shell</p>");
            await new Promise((resolve) => setTimeout(resolve, 30));
            await host.chunk(id, "<p>depois</p></html>");
            host.end(id);
            return;
          }
          if (input.url.startsWith("/isr")) {
            renders++;
            host.head(id, 200, [["x-oxact-cache", "60;t;page"]]);
            await host.chunk(id, "<html>" + input.url + " #" + renders + " nonce=" + input.nonce + "</html>");
            host.end(id);
            return;
          }
          if (input.url.startsWith("/nonce")) {
            await host.chunk(id, "<script nonce=\"" + input.nonce + "\"></script>");
            host.end(id);
            return;
          }
          const user = input.session ? input.session.user : "anonimo";
          await host.chunk(id, encoder.encode("<html>" + input.url + " " + user));
          await host.chunk(id, encoder.encode(input.bootstrapModules.join(",") + "</html>"));
          host.end(id);
        };

        let ecoCalls = 0;
        const texto = { type: "object", properties: { texto: { type: "string", maxLength: 5 } },
                        required: ["texto"], additionalProperties: false };
        const vazio = { type: "object", additionalProperties: false };
        globalThis.__oxact_invoke_handler = async (id, name, payload) => {
          let result;
          if (name === "oxact:actions") {
            result = [
              { id: "eco", policy: { type: "public" }, rateLimit: { max: 3, perSeconds: 60 }, schema: texto },
              { id: "contagem", policy: { type: "public" }, rateLimit: null, schema: vazio },
              { id: "entrar", policy: { type: "public" }, rateLimit: null, schema: vazio },
              { id: "sair", policy: { type: "authenticated" }, rateLimit: null, schema: vazio },
              { id: "admin", policy: { type: "roles", roles: ["admin"] }, rateLimit: null, schema: vazio },
              { id: "privada", policy: { type: "authenticated" }, rateLimit: null, schema: vazio },
            ];
          } else {
            const { id: action, input, session } = payload;
            if (action === "eco") { ecoCalls++; result = { ok: true, data: input.texto.toUpperCase() }; }
            if (action === "contagem") result = { ok: true, data: ecoCalls };
            if (action === "entrar") result = { ok: true, data: null, session: { type: "signIn", user: "ana", data: { roles: ["leitor"] } } };
            if (action === "sair") result = { ok: true, data: null, session: { type: "signOut" } };
            if (action === "admin") result = { ok: true, data: "admin" };
            if (action === "privada") result = { ok: true, data: session.user };
          }
          host.reply(id, result);
          host.end(id);
        };
    "#;

    const PEER: ([u8; 4], u16) = ([127, 0, 0, 1], 9);

    /// A borda HTTP inteira (headers de segurança, rate limit global, hot
    /// path e `Router`), sem socket: a mesma função que cada conexão chama.
    #[derive(Clone)]
    struct Server(crate::http::Http);

    impl Server {
        async fn oneshot(self, request: Request<Body>) -> Result<Response, Infallible> {
            self.from(PEER.into(), request).await
        }

        async fn from(
            &self,
            peer: std::net::SocketAddr,
            request: Request<Body>,
        ) -> Result<Response, Infallible> {
            self.0.respond(request, peer).await
        }
    }

    async fn app(dist: &std::path::Path) -> Server {
        app_with(dist, HttpOptions::default()).await
    }

    async fn app_with(dist: &std::path::Path, options: HttpOptions) -> Server {
        let pool = RenderPool::start(
            ServerSource::Bundle(BUNDLE.to_owned()),
            PoolOptions {
                workers: 1,
                limits: Limits::default(),
                allow_net: vec![],
                database: None,
                cache: None,
            },
        )
        .unwrap();
        let manifest = actions::load_manifest(&pool).await.unwrap();
        let security = security(SecurityConfig {
            secret: None,
            secure_cookies: true,
            ..SecurityConfig::default()
        })
        .unwrap();
        let assets = oxact_bundle::load_dir(&dist.join("client")).unwrap();
        let (assets, images) = crate::images::production(assets, &[]);
        let app = build_app(
            pool,
            vec!["/assets/app.js".into()],
            oxact_bundle::StaticFiles::new(assets),
            manifest,
            security,
            options,
            crate::edge::Edge::default(),
            images,
        )
        .unwrap();
        Server(crate::http::Http::new(app))
    }

    fn temp_dist() -> std::path::PathBuf {
        // Uma vez por processo: os testes rodam em paralelo, e regravar o
        // arquivo (truncar e escrever) enquanto outro teste o lê dava um
        // `app.js` vazio de vez em quando.
        static DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
        DIR.get_or_init(|| {
            let dir = std::env::temp_dir().join(format!("oxact-test-{}", std::process::id()));
            std::fs::create_dir_all(dir.join("client/assets")).unwrap();
            std::fs::write(dir.join("client/assets/app.js"), "console.log(1)").unwrap();
            dir
        })
        .clone()
    }

    fn action(id: &str, body: &str) -> axum::http::request::Builder {
        let _ = body;
        Request::post(format!("/_oxact/action/{id}"))
            .header("content-type", "application/json")
            .header("x-oxact-action", "1")
            .header("sec-fetch-site", "same-origin")
    }

    async fn call(app: &Server, request: Request<Body>) -> (StatusCode, Option<String>, Value) {
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let cookie = response
            .headers()
            .get(header::SET_COOKIE)
            .map(|v| v.to_str().unwrap().to_owned());
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (
            status,
            cookie,
            serde_json::from_slice(&body).unwrap_or(Value::Null),
        )
    }

    fn post(id: &str, input: Value) -> Request<Body> {
        action(id, "")
            .body(Body::from(json!({ "input": input }).to_string()))
            .unwrap()
    }

    /// ADR-0014: o Flight de uma página em GET /_oxact/rsc/..., com o
    /// tipo decidido no Rust; redirect vira instrução JSON; e o servidor
    /// nunca aceita Flight do navegador (405 nas páginas, 415 nas actions).
    #[tokio::test(flavor = "multi_thread")]
    async fn flight_route_and_methods() {
        let app = app(&temp_dist()).await;
        let flight = |path: &str| {
            Request::get(path)
                .header("x-oxact-rsc", "1")
                .body(Body::empty())
                .unwrap()
        };

        let response = app
            .clone()
            .oneshot(flight("/_oxact/rsc/rota?x=1"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/x-component; charset=utf-8"
        );
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&body[..], b"0:{\"url\":\"/rota?x=1\"}\n");

        let response = app.clone().oneshot(flight("/_oxact/rsc")).await.unwrap();
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&body[..], b"0:{\"url\":\"/\"}\n");

        let response = app
            .clone()
            .oneshot(flight("/_oxact/rsc/vai"))
            .await
            .unwrap();
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["redirect"], "/destino");

        // Sem o header do router do cliente: não é uma navegação do app.
        let response = app
            .clone()
            .oneshot(
                Request::get("/_oxact/rsc/rota")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        for (method, uri) in [
            ("POST", "/"),
            ("PUT", "/rota"),
            ("POST", "/_oxact/rsc/rota"),
        ] {
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header("content-type", "text/x-component")
                .header("x-oxact-rsc", "1")
                .body(Body::from("0:[\"$@1\"]"))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method} {uri}"
            );
        }
        // Action: JSON (ou o multipart do upload); Flight nunca.
        let mut request = post("eco", json!({ "texto": "a" }));
        request
            .headers_mut()
            .insert("content-type", "text/x-component".parse().unwrap());
        let (status, _, _) = call(&app, request).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

        // Formulário numa página: só com o `$ACTION_ID_` de uma action do
        // oxact (forms.rs). Sem ele, ou com o `$ACTION_REF_` do Flight, 405.
        for (content_type, body) in [
            ("application/x-www-form-urlencoded", "texto=oi"),
            (
                "application/x-www-form-urlencoded",
                "%24ACTION_REF_1=&texto=oi",
            ),
            (
                "multipart/form-data; boundary=x",
                "--x\r\ncontent-disposition: form-data; name=\"$ACTION_REF_1\"\r\n\r\n\r\n--x--\r\n",
            ),
        ] {
            let request = Request::post("/rota")
                .header("content-type", content_type)
                .header("sec-fetch-site", "same-origin")
                .body(Body::from(body))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED, "{body}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn renders_html_with_query_and_bootstrap_modules() {
        let response = app(&temp_dist())
            .await
            .oneshot(Request::get("/rota?x=1").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&body[..], b"<html>/rota?x=1 anonimo/assets/app.js</html>");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn error_before_shell_is_500_without_details() {
        let response = app(&temp_dist())
            .await
            .oneshot(Request::get("/quebra").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert!(!String::from_utf8_lossy(&body).contains("senha"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn serves_client_assets() {
        let response = app(&temp_dist())
            .await
            .oneshot(Request::get("/assets/app.js").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&body[..], b"console.log(1)");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn csrf_and_unknown_actions_are_rejected_before_js() {
        let app = app(&temp_dist()).await;
        let no_header = Request::post("/_oxact/action/eco")
            .header("content-type", "application/json")
            .header("sec-fetch-site", "same-origin")
            .body(Body::from(r#"{"input":{"texto":"oi"}}"#))
            .unwrap();
        assert_eq!(call(&app, no_header).await.2["error"]["code"], "csrf");

        let cross_site = Request::post("/_oxact/action/eco")
            .header("content-type", "application/json")
            .header("x-oxact-action", "1")
            .header("sec-fetch-site", "cross-site")
            .body(Body::from(r#"{"input":{"texto":"oi"}}"#))
            .unwrap();
        let (status, _, body) = call(&app, cross_site).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("csrf"))
        );

        let (status, _, _) = call(&app, post("nao-existe", json!({}))).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(call(&app, post("contagem", json!({}))).await.2["data"], 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn invalid_payload_never_reaches_js() {
        let app = app(&temp_dist()).await;
        let (status, _, body) = call(&app, post("eco", json!({ "texto": "ola" }))).await;
        assert_eq!(
            (status, body["data"].as_str()),
            (StatusCode::OK, Some("OLA"))
        );

        let (status, _, body) = call(&app, post("eco", json!({ "texto": "longo demais" }))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body["error"]["issues"][0]["path"], "/texto");
        let (status, _, _) = call(&app, post("eco", json!({ "texto": "ok", "extra": 1 }))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        let malformed = action("eco", "").body(Body::from("{nao e json")).unwrap();
        assert_eq!(
            call(&app, malformed).await.0,
            StatusCode::TOO_MANY_REQUESTS,
            "cota de 3 gasta"
        );
        assert_eq!(
            call(&app, post("contagem", json!({}))).await.2["data"],
            1,
            "o JS só rodou a válida"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rate_limit_per_action() {
        let app = app(&temp_dist()).await;
        for _ in 0..3 {
            assert_eq!(
                call(&app, post("eco", json!({ "texto": "a" }))).await.0,
                StatusCode::OK
            );
        }
        let (status, _, body) = call(&app, post("eco", json!({ "texto": "a" }))).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::TOO_MANY_REQUESTS, Some("rate_limited"))
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn session_lifecycle_and_policies() {
        let app = app(&temp_dist()).await;
        let (status, _, _) = call(&app, post("privada", json!({}))).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let (status, cookie, body) = call(&app, post("entrar", json!({}))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["session"]["user"], "ana");
        let cookie = cookie.expect("Set-Cookie");
        assert!(
            cookie.contains("HttpOnly")
                && cookie.contains("SameSite=Lax")
                && cookie.contains("Secure")
        );
        let pair = cookie.split(';').next().unwrap().to_owned();

        let with_cookie = |id: &str, cookie: &str| {
            action(id, "")
                .header(header::COOKIE, cookie)
                .body(Body::from(r#"{"input":{}}"#))
                .unwrap()
        };
        assert_eq!(
            call(&app, with_cookie("privada", &pair)).await.2["data"],
            "ana"
        );
        assert_eq!(
            call(&app, with_cookie("admin", &pair)).await.0,
            StatusCode::FORBIDDEN,
            "sem o papel admin"
        );

        // Cookie adulterado = sem sessão.
        let tampered = format!("{}x", pair);
        assert_eq!(
            call(&app, with_cookie("privada", &tampered)).await.0,
            StatusCode::UNAUTHORIZED
        );

        // A página também recebe a sessão verificada.
        let page = app
            .clone()
            .oneshot(
                Request::get("/")
                    .header(header::COOKIE, &pair)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let html = to_bytes(page.into_body(), usize::MAX).await.unwrap();
        assert!(String::from_utf8_lossy(&html).contains("/ ana"));

        let (_, cookie, body) = call(&app, with_cookie("sair", &pair)).await;
        assert!(cookie.unwrap().contains("Max-Age=0"));
        assert!(body["session"].is_null());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn payload_limit() {
        let app = app(&temp_dist()).await;
        let big = format!(
            r#"{{"input":{{"texto":"{}"}}}}"#,
            "x".repeat(2 * 1024 * 1024)
        );
        let request = action("eco", "").body(Body::from(big)).unwrap();
        let (status, _, body) = call(&app, request).await;
        // O cliente lê o código do JSON (antes vinha o texto do axum).
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::PAYLOAD_TOO_LARGE, Some("payload_too_large"))
        );
    }

    fn get(path: &str) -> axum::http::request::Builder {
        Request::get(path)
    }

    async fn body_of(response: Response) -> Vec<u8> {
        to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec()
    }

    fn gunzip(data: &[u8]) -> String {
        use std::io::Write;
        let mut decoder = flate2::write::GzDecoder::new(Vec::new());
        let _ = decoder.write_all(data);
        let _ = decoder.flush();
        String::from_utf8_lossy(decoder.get_ref()).into_owned()
    }

    fn unbrotli(data: &[u8]) -> String {
        use std::io::Read;
        let mut out = Vec::new();
        brotli::Decompressor::new(data, 4096)
            .read_to_end(&mut out)
            .unwrap();
        String::from_utf8(out).unwrap()
    }

    fn header_of<'a>(response: &'a Response, name: &str) -> Option<&'a str> {
        response.headers().get(name).map(|v| v.to_str().unwrap())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rate_limit_uses_forwarded_ip_only_from_trusted_proxy() {
        let behind_proxy = app_with(
            &temp_dist(),
            HttpOptions {
                trusted_proxies: vec!["10.0.0.0/8".parse().unwrap()],
                ..HttpOptions::default()
            },
        )
        .await;
        let proxy: std::net::SocketAddr = ([10, 0, 0, 2], 5000).into();
        let from = |client: &str| {
            action("eco", "")
                .header("x-forwarded-for", format!("6.6.6.6, {client}"))
                .body(Body::from(r#"{"input":{"texto":"a"}}"#))
                .unwrap()
        };
        let status = |r: Response| r.status();
        for _ in 0..3 {
            let r = behind_proxy.from(proxy, from("203.0.113.1")).await.unwrap();
            assert_eq!(status(r), StatusCode::OK);
        }
        let r = behind_proxy.from(proxy, from("203.0.113.1")).await.unwrap();
        assert_eq!(
            status(r),
            StatusCode::TOO_MANY_REQUESTS,
            "a cota é do cliente"
        );
        let r = behind_proxy.from(proxy, from("203.0.113.2")).await.unwrap();
        assert_eq!(
            status(r),
            StatusCode::OK,
            "outro cliente atrás do mesmo proxy"
        );

        // Sem proxies confiáveis o header é ignorado: forjar o XFF não dá cota nova.
        let direct = app(&temp_dist()).await;
        for n in 0..3 {
            let r = direct
                .from(proxy, from(&format!("198.51.100.{n}")))
                .await
                .unwrap();
            assert_eq!(status(r), StatusCode::OK);
        }
        let r = direct.from(proxy, from("198.51.100.9")).await.unwrap();
        assert_eq!(status(r), StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn global_rate_limit_counts_pages_and_actions_not_assets() {
        let app = app_with(
            &temp_dist(),
            HttpOptions {
                rate_limit: Some(oxact_security::Quota {
                    max: 2,
                    per_seconds: 60,
                }),
                ..HttpOptions::default()
            },
        )
        .await;
        for _ in 0..5 {
            let r = app
                .clone()
                .oneshot(get("/assets/app.js").body(Body::empty()).unwrap());
            assert_eq!(
                r.await.unwrap().status(),
                StatusCode::OK,
                "estáticos não contam"
            );
        }
        let page = || get("/rota").body(Body::empty()).unwrap();
        assert_eq!(
            app.clone().oneshot(page()).await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            call(&app, post("contagem", json!({}))).await.0,
            StatusCode::OK
        );
        let r = app.clone().oneshot(page()).await.unwrap();
        assert_eq!(r.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(header_of(&r, "x-content-type-options"), Some("nosniff"));
        let (status, _, body) = call(&app, post("contagem", json!({}))).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::TOO_MANY_REQUESTS, Some("rate_limited"))
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn security_headers_and_csp_nonce_per_response() {
        let app = app(&temp_dist()).await;
        let response = app
            .clone()
            .oneshot(get("/nonce").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            header_of(&response, "x-content-type-options"),
            Some("nosniff")
        );
        assert_eq!(
            header_of(&response, "referrer-policy"),
            Some("strict-origin-when-cross-origin")
        );
        assert_eq!(header_of(&response, "x-frame-options"), Some("SAMEORIGIN"));
        assert_eq!(header_of(&response, "strict-transport-security"), None);
        let csp = header_of(&response, "content-security-policy")
            .unwrap()
            .to_owned();
        let html = String::from_utf8(body_of(response).await).unwrap();
        let nonce = html
            .split("nonce=\"")
            .nth(1)
            .and_then(|rest| rest.split('"').next())
            .unwrap();
        assert!(nonce.len() >= 22, "nonce chegou ao render: {html}");
        assert!(csp.contains(&format!("'nonce-{nonce}'")), "{csp}");
        assert!(csp.contains("script-src 'self'") && csp.contains("frame-ancestors 'self'"));

        let again = app
            .clone()
            .oneshot(get("/nonce").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let other = header_of(&again, "content-security-policy").unwrap();
        assert!(!other.contains(nonce), "um nonce novo por resposta");

        // Respostas JSON e estáticos: headers fixos, sem CSP.
        let asset = app
            .clone()
            .oneshot(get("/assets/app.js").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(header_of(&asset, "x-content-type-options"), Some("nosniff"));
        assert_eq!(header_of(&asset, "content-security-policy"), None);

        let custom = app_with(
            &temp_dist(),
            HttpOptions {
                headers: SecurityHeaders {
                    csp: CspMode::Off,
                    hsts_max_age: Some(31_536_000),
                    frame: crate::options::FrameOptions::Deny,
                    ..SecurityHeaders::default()
                },
                ..HttpOptions::default()
            },
        )
        .await;
        let response = custom
            .oneshot(get("/nonce").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(header_of(&response, "content-security-policy"), None);
        assert_eq!(header_of(&response, "x-frame-options"), Some("DENY"));
        assert_eq!(
            header_of(&response, "strict-transport-security"),
            Some("max-age=31536000; includeSubDomains")
        );
        let html = String::from_utf8(body_of(response).await).unwrap();
        assert!(
            html.contains("nonce=\"undefined\""),
            "sem CSP, sem nonce: {html}"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn compresses_dynamic_html_by_accept_encoding() {
        let app = app(&temp_dist()).await;
        let request = |encoding: &str| {
            get("/grande")
                .header(header::ACCEPT_ENCODING, encoding)
                .body(Body::empty())
                .unwrap()
        };
        let plain = body_of(app.clone().oneshot(request("identity")).await.unwrap()).await;

        let response = app
            .clone()
            .oneshot(request("gzip, deflate, br, zstd"))
            .await
            .unwrap();
        assert_eq!(header_of(&response, "content-encoding"), Some("br"));
        assert!(
            response
                .headers()
                .get_all(header::VARY)
                .iter()
                .any(|v| v == "accept-encoding")
        );
        // Se a página terminou numa rodada só, o Content-Length é o do corpo
        // comprimido; senão (máquina ocupada) ela sai em streaming, sem ele.
        let length = axum::body::HttpBody::size_hint(response.body()).exact();
        let br = body_of(response).await;
        assert!(length.is_none_or(|length| length == br.len() as u64));
        assert!(
            br.len() * 10 < plain.len(),
            "{} de {}",
            br.len(),
            plain.len()
        );
        assert_eq!(unbrotli(&br).as_bytes(), plain.as_slice());

        let response = app.clone().oneshot(request("gzip")).await.unwrap();
        assert_eq!(header_of(&response, "content-encoding"), Some("gzip"));
        assert_eq!(
            gunzip(&body_of(response).await).as_bytes(),
            plain.as_slice()
        );

        let response = app.clone().oneshot(request("zstd")).await.unwrap();
        assert_eq!(header_of(&response, "content-encoding"), Some("zstd"));
        let zstd = zstd::decode_all(body_of(response).await.as_slice()).unwrap();
        assert_eq!(zstd, plain);

        // Pequena demais para valer a pena; e sem Accept-Encoding, crua.
        let small = app.clone().oneshot(
            get("/rota")
                .header(header::ACCEPT_ENCODING, "br")
                .body(Body::empty())
                .unwrap(),
        );
        let small = small.await.unwrap();
        // O limiar vale para a resposta completa; em streaming (o fim do
        // render chegou depois do primeiro pedaço) o tamanho é desconhecido.
        if axum::body::HttpBody::size_hint(small.body())
            .exact()
            .is_some()
        {
            assert_eq!(header_of(&small, "content-encoding"), None);
        }
        assert!(
            small
                .headers()
                .get_all(header::VARY)
                .iter()
                .any(|v| v == "accept-encoding")
        );
        let none = app
            .clone()
            .oneshot(get("/grande").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(header_of(&none, "content-encoding"), None);

        // Desligada (ex.: CDN na frente comprime).
        let off = app_with(
            &temp_dist(),
            HttpOptions {
                compression: Compression {
                    enabled: false,
                    ..Compression::default()
                },
                ..HttpOptions::default()
            },
        )
        .await;
        let response = off.oneshot(request("br")).await.unwrap();
        assert_eq!(header_of(&response, "content-encoding"), None);
        assert!(
            !response
                .headers()
                .get_all(header::VARY)
                .iter()
                .any(|v| v == "accept-encoding")
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn streaming_compression_flushes_each_chunk() {
        use futures::StreamExt;
        let app = app(&temp_dist()).await;
        let response = app
            .oneshot(
                get("/stream")
                    .header(header::ACCEPT_ENCODING, "gzip")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(header_of(&response, "content-encoding"), Some("gzip"));
        assert_eq!(
            axum::body::HttpBody::size_hint(response.body()).exact(),
            None,
            "streaming"
        );
        let mut body = response.into_body().into_data_stream();
        let mut received = Vec::new();
        // O shell chega e já dá para descomprimir antes do resto existir.
        received.extend_from_slice(&body.next().await.unwrap().unwrap());
        assert_eq!(gunzip(&received), "<html><p>shell</p>");
        while let Some(chunk) = body.next().await {
            received.extend_from_slice(&chunk.unwrap());
        }
        assert_eq!(gunzip(&received), "<html><p>shell</p><p>depois</p></html>");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn isr_key_ignores_query_and_answers_304() {
        let app = app(&temp_dist()).await;
        let fetch = |url: &str| {
            let app = app.clone();
            let request = get(url).body(Body::empty()).unwrap();
            async move {
                let response = app.oneshot(request).await.unwrap();
                let state = header_of(&response, "x-oxact-cache").map(str::to_owned);
                let etag = header_of(&response, "etag").map(str::to_owned);
                let csp = header_of(&response, "content-security-policy").map(str::to_owned);
                let html = String::from_utf8(body_of(response).await).unwrap();
                (state, html, etag, csp)
            }
        };
        // 1ª vez: a lista da query ainda é desconhecida, nada é guardado.
        let (state, html, _, _) = fetch("/isr?x=1").await;
        assert_eq!(
            (state.as_deref(), html.contains("/isr?x=1 #1")),
            (Some("MISS"), true)
        );
        // Agora a rota é conhecida: renderiza a URL canônica e guarda.
        let (state, html, _, _) = fetch("/isr?x=2").await;
        assert_eq!(state.as_deref(), Some("MISS"));
        assert!(html.contains("/isr #2"), "o loader não vê o ?x: {html}");
        // Outras queries fora da lista caem na mesma entrada.
        let (state, html, etag, csp) = fetch("/isr?x=3&y=4").await;
        assert_eq!(state.as_deref(), Some("HIT"));
        assert!(html.contains("/isr #2"));
        let nonce = html
            .split("nonce=")
            .nth(1)
            .unwrap()
            .trim_end_matches("</html>");
        assert!(
            csp.unwrap().contains(&format!("'nonce-{nonce}'")),
            "a página guardada leva a CSP do nonce dela"
        );
        // `page` está na lista: é outra página.
        let (state, html, _, _) = fetch("/isr?page=2&x=1").await;
        assert_eq!(state.as_deref(), Some("MISS"));
        assert!(html.contains("/isr?page=2 #3"));
        let (state, html, _, _) = fetch("/isr?x=5&page=2").await;
        assert_eq!((state.as_deref(), html.contains("#3")), (Some("HIT"), true));

        // ETag forte e 304.
        let etag = etag.expect("ETag no HIT");
        let response = app
            .clone()
            .oneshot(
                get("/isr")
                    .header(header::IF_NONE_MATCH, &etag)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(header_of(&response, "etag"), Some(etag.as_str()));
        assert!(body_of(response).await.is_empty());
        let changed = get("/isr").header(header::IF_NONE_MATCH, "\"velho\"");
        let response = app
            .clone()
            .oneshot(changed.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn static_files_have_etag_and_304() {
        let app = app(&temp_dist()).await;
        let response = app
            .clone()
            .oneshot(get("/assets/app.js").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let etag = header_of(&response, "etag").unwrap().to_owned();
        assert_eq!(etag, oxact_bundle::etag(b"console.log(1)"));
        let response = app
            .clone()
            .oneshot(
                get("/assets/app.js")
                    .header(header::IF_NONE_MATCH, format!("\"outro\", W/{etag}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(header_of(&response, "etag"), Some(etag.as_str()));
        assert!(header_of(&response, "cache-control").is_some());
        assert_eq!(header_of(&response, "content-type"), None);
        assert!(body_of(response).await.is_empty());
    }
}
