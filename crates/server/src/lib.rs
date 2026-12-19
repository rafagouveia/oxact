//! Borda HTTP do oxact: SSR em streaming, arquivos estáticos e dev server.

mod actions;
mod cache_store;
mod compress;
mod config;
mod cron;
mod dev;
pub mod devtools;
mod draft;
mod edge;
mod forms;
#[cfg(unix)]
mod handoff;
/// Fora do Unix não há passagem de fd: `--handoff` recusa.
#[cfg(not(unix))]
mod handoff {
    use std::net::SocketAddr;
    use std::path::{Path, PathBuf};

    #[derive(Debug, Clone)]
    pub struct HandoffOptions {
        pub socket: PathBuf,
        pub take_over: bool,
    }

    impl HandoffOptions {
        pub fn default_socket(port: u16) -> PathBuf {
            std::env::temp_dir().join(format!("oxact-{port}.sock"))
        }
    }

    pub(crate) struct Inherited {
        pub listeners: Vec<std::net::TcpListener>,
        pub revocations: oxact_security::RevocationSnapshot,
        pub previous_pid: u32,
        pub warm: Vec<crate::warm::WarmUrl>,
    }

    impl Inherited {
        pub(crate) fn ready(self, _: &dyn oxact_security::RevocationStore) -> anyhow::Result<()> {
            Ok(())
        }
    }

    pub(crate) struct Control;

    pub(crate) fn take_over(_: &Path, _: SocketAddr) -> anyhow::Result<Option<Inherited>> {
        anyhow::bail!("--handoff só existe em Linux e macOS")
    }

    pub(crate) fn serve(
        _: &Path,
        _: Vec<std::net::TcpListener>,
        _: SocketAddr,
        _: std::sync::Arc<dyn oxact_security::RevocationStore>,
        _: bool,
        _: impl Fn() -> Vec<crate::warm::WarmUrl> + Send + 'static,
        _: impl Fn() + Send + 'static,
    ) -> anyhow::Result<Control> {
        anyhow::bail!("--handoff só existe em Linux e macOS")
    }
}
mod http;
mod i18n;
mod images;
mod inline_http;
mod isr;
mod mcp;
mod observe;
pub mod options;
mod ppr;
mod prod;
mod replicas;
mod rsc;
mod sessions;
pub mod ssg;
mod upload;
mod warm;
mod ws;

#[cfg(test)]
mod fase14b_tests;
#[cfg(test)]
mod ppr_tests;

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use anyhow::Context;
use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderName, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use oxact_runtime::{Output, RenderInput, RenderPool, ResponseHead};

pub use cache_store::{CacheOptions, StoreKind};
pub use config::{AppConfig, CacheSection, ServerOverrides, ServerSection};
pub use cron::{CronClaim, CronLock, CronOptions, FileLock, LocalLock};
pub use dev::{DevConfig, dev};
pub use handoff::HandoffOptions;
pub use options::{
    Cidr, Compression, CspMode, ExplicitHttp, FrameOptions, HttpOptions, SecurityHeaders,
};
pub use oxact_security::Quota;
pub use prod::{AppSource, ServerConfig, load_dist, serve};
pub use ssg::{PrerenderOptions, PrerenderReport, prerender};
pub use warm::{WarmFile, WarmOptions, WarmReport, WarmUrl, read_file as read_warm_file};

struct App {
    pool: RenderPool,
    /// Módulos ES que o HTML carrega no navegador (entry do cliente e, em dev,
    /// o cliente de HMR do Vite).
    bootstrap_modules: Vec<String>,
    actions: actions::Actions,
    security: actions::Security,
    /// ISR ligado (produção). Em dev as páginas são sempre renderizadas.
    isr: Option<isr::Isr>,
    /// PPR (ADR-0017): shells no cache do Rust e o resume dos buracos.
    ppr: Option<ppr::Ppr>,
    /// Contagem de hits e aquecimento do cache no boot (`server.warm`).
    warm: Option<warm::Warm>,
    /// Arquivos do cliente em memória (com variantes brotli/gzip).
    static_files: oxact_bundle::StaticFiles,
    /// Otimizador de imagens (`/_oxact/image`).
    images: oxact_assets::ImageService,
    /// Config do app, proxy, route handlers e policies (Fase 11).
    edge: edge::Edge,
    /// Proxies, compressão e rate limit global.
    options: HttpOptions,
    /// Headers de segurança já montados (e a CSP com nonce).
    headers: options::PreparedHeaders,
    /// Só em `oxact dev`: o que o MCP (`/_oxact/mcp`) consulta.
    dev: Option<mcp::DevInfo>,
    /// Conexões WebSocket e tópicos (Fase 15).
    ws: Arc<ws::Hub>,
    /// Encerrando porque uma instância nova assumiu os sockets (`--handoff`):
    /// as keep-alive ociosas ganham um prazo para receber o `Connection:
    /// close` na própria resposta (quem reconectar cai na nova).
    handoff_drain: std::sync::atomic::AtomicBool,
}

/// Liga ao pool o que as ops do JS alcançam: as conexões WebSocket e a lista
/// de revogação de sessões.
fn wire_services(app: &App) {
    let services = app.pool.services();
    services.set_realtime(Arc::clone(&app.ws) as Arc<dyn oxact_runtime::Realtime>);
    services.set_revocations(Arc::clone(&app.security.revocations));
}

/// Chave do rate limit global no mesmo limitador das actions (nenhuma action
/// tem esse id: os ids vêm de `arquivo#export`).
const ALL_ROUTES: &str = "oxact:*";

impl App {
    /// IP do cliente, atrás ou não de proxies confiáveis (ver `options`).
    fn client_ip(&self, peer: IpAddr, headers: &axum::http::HeaderMap) -> IpAddr {
        options::client_ip(peer, headers, &self.options.trusted_proxies)
    }

    /// `true` se o IP estourou o rate limit global.
    fn rate_limited(&self, peer: IpAddr, headers: &axum::http::HeaderMap) -> bool {
        let Some(quota) = self.options.rate_limit else {
            return false;
        };
        let ip = self.client_ip(peer, headers);
        !self.security.rate.check(ALL_ROUTES, quota, ip)
    }
}

/// Página só com GET/HEAD (ADR-0014). Sem corpo e sem passar pelo JS.
fn method_not_allowed() -> Response {
    let mut response = StatusCode::METHOD_NOT_ALLOWED.into_response();
    response
        .headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
    response
}

fn too_many_requests() -> Response {
    let mut response = (StatusCode::TOO_MANY_REQUESTS, "Too Many Requests").into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Segurança comum a dev e produção.
pub struct SecurityConfig {
    /// Segredo das sessões (`OXACT_SECRET`, 32+ caracteres). Sem ele, uma
    /// chave aleatória é gerada e as sessões não sobrevivem a um restart.
    pub secret: Option<String>,
    /// Cookies com `Secure` (só HTTPS). Desligue apenas atrás de HTTP local.
    pub secure_cookies: bool,
    /// Segredos antigos (`OXACT_PREVIOUS_SECRETS`): só verificam, para
    /// trocar o `secret` sem derrubar as sessões abertas.
    pub previous_secrets: Vec<String>,
    /// Tempo de vida da sessão em segundos (padrão: 7 dias).
    pub session_max_age_secs: Option<i64>,
    /// Renova o cookie quando passa da metade da vida.
    pub sliding_sessions: bool,
}

impl Default for SecurityConfig {
    fn default() -> Self {
        Self {
            secret: None,
            secure_cookies: true,
            previous_secrets: Vec::new(),
            session_max_age_secs: None,
            sliding_sessions: false,
        }
    }
}

/// Runtime JS que roda o Vite (dev e build): `OXACT_JS_RUNTIME`, senão
/// `node`, senão `bun`. O app escolhe o gerenciador de pacotes; aqui só é
/// preciso algum runtime capaz de rodar o Vite.
pub fn js_runtime() -> anyhow::Result<std::path::PathBuf> {
    if let Some(path) = std::env::var_os("OXACT_JS_RUNTIME").filter(|p| !p.is_empty()) {
        return Ok(path.into());
    }
    for name in ["node", "bun"] {
        if let Some(path) = find_in_path(name) {
            return Ok(path);
        }
    }
    anyhow::bail!("nenhum runtime JavaScript encontrado: instale o Node 24+ ou o Bun")
}

fn find_in_path(name: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    let executable_name = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&path).find_map(|dir| {
        let candidate = dir.join(&executable_name);
        let executable =
            std::fs::metadata(&candidate).is_ok_and(|m| m.is_file() && is_executable(&m));
        executable.then_some(candidate)
    })
}

#[cfg(all(test, windows))]
#[test]
fn finds_windows_executable_on_path() {
    // System32 provides cmd.exe on Windows. Do not execute it or change PATH.
    let path = find_in_path("cmd").expect("cmd.exe on PATH");
    assert_eq!(path.extension().unwrap(), "exe");
}

#[cfg(unix)]
fn is_executable(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(_metadata: &std::fs::Metadata) -> bool {
    true
}

/// Conecta ao banco de `DATABASE_URL`, se houver.
async fn connect_database(
    url: Option<&str>,
    workers: usize,
) -> anyhow::Result<Option<Arc<oxact_db::Database>>> {
    let Some(url) = url else { return Ok(None) };
    oxact_runtime::install_crypto_provider();
    // Uma conexão por isolate mais folga; SQLite grava em uma só.
    let max = u32::try_from(workers * 2 + 2).unwrap_or(32);
    let database = oxact_db::Database::connect(url, max)
        .await
        .map_err(|e| anyhow::anyhow!("DATABASE_URL: {e}"))?;
    tracing::info!(dialect = database.dialect(), "banco conectado");
    Ok(Some(Arc::new(database)))
}

fn security(config: SecurityConfig) -> anyhow::Result<actions::Security> {
    sessions::security(config)
}

/// Rotas comuns: actions e SSR. Produção acrescenta os assets.
fn app_router(app: Arc<App>) -> Router {
    Router::new()
        .route(
            "/_oxact/action/{id}",
            // O limite do corpo é aplicado pela própria action, depois do
            // portão de segurança (o JSON tem 1 MiB; o multipart, o `upload`).
            axum::routing::post(actions::handle),
        )
        .route("/_oxact/data", axum::routing::get(actions::data))
        .route("/_oxact/rsc/{*path}", axum::routing::get(rsc::handle))
        .route("/_oxact/rsc", axum::routing::get(rsc::handle_root))
        // Só em dev (fora dele, 404) e só de localhost.
        .route("/_oxact/mcp", axum::routing::any(mcp::handle))
        .route("/_oxact/dev/log", axum::routing::post(mcp::browser_log))
        .route("/_oxact/image", axum::routing::get(images::handle))
        .fallback(static_or_render)
        .with_state(app)
}

async fn listen(
    addr: SocketAddr,
    app: Arc<App>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    let listener = std::net::TcpListener::bind(addr).with_context(|| format!("abrindo {addr}"))?;
    listener.set_nonblocking(true)?;
    serve_on(vec![listener], app, shutdown).await
}

/// Servidor HTTP compartilhado em sockets já abertos (um, ou os herdados de
/// um handoff vindos do modo na thread do isolate).
async fn serve_on(
    listeners: Vec<std::net::TcpListener>,
    app: Arc<App>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    let addr = listeners
        .first()
        .and_then(|l| l.local_addr().ok())
        .context("nenhum socket para ouvir")?;
    tracing::info!(sockets = listeners.len(), "ouvindo em http://{addr}");
    let http = http::Http::new(app);
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let mut servers = Vec::with_capacity(listeners.len());
    for listener in listeners {
        let listener = tokio::net::TcpListener::from_std(listener)?;
        let mut stopped = stopped.clone();
        servers.push(tokio::spawn(http.clone().serve(listener, async move {
            let _ = stopped.wait_for(|stop| *stop).await;
        })));
    }
    drop(http);
    shutdown.await;
    let _ = stop.send(true);
    for server in servers {
        let _ = server.await;
    }
    Ok(())
}

/// Resolve no Ctrl+C ou no SIGTERM (Unix), para encerrar com limpeza.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = term.recv() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Arquivo do cliente, se existir; senão, SSR. Recebe a requisição inteira
/// para não copiar URI e headers (os extratores do axum clonam). O rate limit
/// global já foi conferido antes do `Router` (`http.rs`).
async fn static_or_render(
    State(app): State<Arc<App>>,
    request: axum::extract::Request,
) -> Response {
    serve_page(&app, request, None).await
}

/// GET/HEAD de página ou arquivo do cliente (também chamado direto pelo
/// servidor HTTP, sem passar pelo `Router`). Com `peer`, confere o rate limit
/// global (os arquivos estáticos não contam).
async fn serve_page(
    app: &Arc<App>,
    request: axum::extract::Request,
    peer: Option<IpAddr>,
) -> Response {
    let (parts, body) = request.into_parts();
    if app.edge.active() {
        return edge::serve(app, parts, body, peer).await;
    }
    // Sem route handlers (senão o edge estaria ativo): GET/HEAD, ou POST de um
    // formulário que o forms.rs reconhece. Outro corpo (Flight...) nunca chega
    // ao JS por aqui (ADR-0014).
    let form_post = parts.method == axum::http::Method::POST && forms::is_form(&parts.headers);
    if parts.method != axum::http::Method::GET
        && parts.method != axum::http::Method::HEAD
        && !form_post
    {
        edge::discard_body(body, &parts.headers).await;
        return method_not_allowed();
    }
    if let Some((asset, etag)) = app.static_files.lookup(parts.uri.path()) {
        return serve_asset(asset, etag, &parts.headers);
    }
    if let Some(peer) = peer
        && app.rate_limited(peer, &parts.headers)
    {
        return too_many_requests();
    }
    if form_post {
        let ip = edge::peer_ip(&parts, peer);
        return forms::handle(app, &parts.uri, &parts.headers, body, ip).await;
    }
    render(app, &parts.uri, &parts.headers).await
}

fn header_str(headers: &axum::http::HeaderMap, name: HeaderName) -> &str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

fn serve_asset(
    asset: &oxact_bundle::Asset,
    etag: &str,
    headers: &axum::http::HeaderMap,
) -> Response {
    let (body, encoding) =
        oxact_bundle::negotiate(asset, header_str(headers, header::ACCEPT_ENCODING));
    let etag = oxact_bundle::variant_etag(etag, encoding);
    // O navegador já tem estes bytes: 304 sem corpo.
    let not_modified =
        oxact_bundle::etag_matches(header_str(headers, header::IF_NONE_MATCH), &etag);
    let mut response = if not_modified {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        response
    } else {
        Response::new(Body::from(body.clone()))
    };
    let out = response.headers_mut();
    if !not_modified {
        out.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(asset.content_type),
        );
        if let Some(encoding) = encoding {
            out.insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
        }
    }
    if let Ok(etag) = HeaderValue::from_str(&etag) {
        out.insert(header::ETAG, etag);
    }
    if asset.brotli.is_some() || asset.gzip.is_some() {
        out.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    // Arquivos de /assets têm hash no nome (Vite): nunca mudam.
    let cache = if asset.path.starts_with("/assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=3600"
    };
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    response
}

/// O que muda numa renderização além da URL e dos headers.
#[derive(Default)]
struct RenderExtra {
    /// 401/403: a policy da rota negou; só a página especial renderiza.
    status: Option<u16>,
    /// Só o Flight da rota (modo RSC, `/_oxact/rsc/...`).
    flight: bool,
    /// Re-render de um formulário enviado sem JS, com o estado da action.
    form_state: Option<Box<serde_json::Value>>,
}

/// Prefixo das entradas de Flight no ISR: a mesma página, outro tipo, as
/// mesmas tags.
pub(crate) const FLIGHT_PREFIX: &str = "/_oxact/rsc";

/// O tipo de uma resposta de Flight (decidido aqui, nunca pelo JS).
pub(crate) const FLIGHT_TYPE: &str = "text/x-component; charset=utf-8";

async fn render(app: &Arc<App>, uri: &Uri, headers: &axum::http::HeaderMap) -> Response {
    render_with(app, uri, headers, RenderExtra::default()).await
}

async fn render_with(
    app: &Arc<App>,
    uri: &Uri,
    headers: &axum::http::HeaderMap,
    extra: RenderExtra,
) -> Response {
    let page_url = uri
        .path_and_query()
        .map_or_else(|| uri.path().to_owned(), |pq| pq.as_str().to_owned());
    // O Flight de uma página entra no ISR com o prefixo: outra entrada, as
    // mesmas tags (o `revalidateTag` invalida as duas).
    let url = if extra.flight {
        format!("{FLIGHT_PREFIX}{page_url}")
    } else {
        page_url
    };
    let session = app.security.session(headers);
    // Draft mode (preview): nada de ISR, SSG nem PPR, na leitura e na escrita.
    let draft = draft::is_draft(app, headers);

    // PPR (ADR-0017): o shell sai do cache, com ou sem sessão (ele nunca a
    // vê); só os buracos rodam no isolate. Sem shell ainda, segue o SSR.
    if let Some(ppr) = app.ppr.as_ref()
        && !draft
        && !extra.flight
        && extra.status.is_none()
        && extra.form_state.is_none()
        && let Some(key) = ppr.canonical(&url)
        && let Some(response) = ppr
            .serve(
                app,
                &key,
                headers,
                session.as_ref().map(actions::session_view),
            )
            .await
    {
        if session.is_none()
            && let Some(warm) = app.warm.as_ref()
        {
            warm.record(&key, headers);
        }
        return response;
    }

    // Páginas de quem tem sessão nunca vêm nem vão para o cache.
    let isr = app.isr.as_ref().filter(|_| {
        session.is_none() && !draft && extra.status.is_none() && extra.form_state.is_none()
    });
    let mut guard = None;
    // A URL que o React vê: num caminho com ISR, a canônica (só a query da
    // lista da rota), a mesma que identifica a página no cache.
    let mut rendered = None;
    if let Some(isr) = isr
        && let Some(key) = isr.canonical(&url)
    {
        match isr.lookup(app, &key, headers).await {
            Ok(response) => {
                if let Some(warm) = app.warm.as_ref() {
                    warm.record(&key, headers);
                }
                return response;
            }
            Err(owner) => guard = owner,
        }
        rendered = Some(key);
    }
    let rendered = rendered.unwrap_or_else(|| url.clone());
    let react_url = if extra.flight {
        rendered
            .strip_prefix(FLIGHT_PREFIX)
            .unwrap_or(&rendered)
            .to_owned()
    } else {
        rendered.clone()
    };

    // Nonce novo por resposta: o React o põe nos scripts que gera, e o header
    // da CSP autoriza só ele. O Flight não é HTML: sem nonce nem CSP.
    let csp = if extra.flight {
        None
    } else {
        app.headers.csp()
    };
    let input = RenderInput {
        url: react_url,
        kind: extra.flight.then_some("flight"),
        bootstrap_modules: app.bootstrap_modules.clone(),
        session: session.as_ref().map(actions::session_view),
        nonce: csp.as_ref().map(|(nonce, _)| nonce.clone()),
        // O preview e o locale da URL vêm do Rust (`draftMode()`, `getLocale()`).
        headers: draft::trusted_headers(
            edge::request_headers(headers),
            draft,
            app.edge
                .current_config()
                .i18n
                .as_ref()
                .map(|i18n| {
                    i18n.locale_of(uri.path())
                        .unwrap_or(&i18n.default_locale)
                        .to_owned()
                })
                .as_deref(),
        ),
        status: extra.status,
        form_state: extra.form_state,
        ..Default::default()
    };
    let clock = observe::start_clock();
    let mut stream = match app.pool.render(input).await {
        Ok(stream) => stream,
        Err(error) => return internal_error(&error.to_string()),
    };

    // Espera o primeiro pedaço para decidir status e headers: um erro antes
    // do shell ainda pode virar 500; depois disso o status já foi enviado.
    let mut head = ResponseHead {
        status: 200,
        headers: Vec::new(),
    };
    let first = loop {
        match stream.next().await {
            Some(Ok(Output::Head(h))) => head = h,
            Some(Ok(Output::Chunk(chunk))) => break chunk,
            Some(Err(error)) => return internal_error(&error.0),
            None => break Bytes::new(),
        }
    };
    observe::first_byte(clock);

    // O que já chegou sem esperar. Uma página sem Suspense pendente termina
    // na mesma rodada do JS: vira um corpo só, com Content-Length e uma
    // escrita, em vez de streaming em pedaços.
    let mut ready = ReadyBody::default();
    ready.push(first);
    let mut complete = stream.is_done();
    while !complete {
        match stream.try_next() {
            Ok(Some(Ok(Output::Chunk(chunk)))) => ready.push(chunk),
            Ok(Some(Ok(Output::Head(_)))) => {
                tracing::warn!("status/headers definidos depois do primeiro byte: ignorados");
            }
            // Nada foi enviado ainda: dá para responder 500.
            Ok(Some(Err(error))) => return internal_error(&error.0),
            Ok(None) => complete = true,
            Err(()) => break,
        }
    }

    if extra.flight {
        // Redirect (loader, proxy): o `fetch` do cliente seguiria sozinho para
        // o HTML; vira uma instrução para o router do cliente.
        if (300..400).contains(&head.status) {
            let location = head
                .headers
                .iter()
                .find(|(name, _)| name == "location")
                .map(|(_, value)| value.clone())
                .unwrap_or_else(|| "/".to_owned());
            drop(guard);
            return rsc::directive(
                &serde_json::json!({ "status": head.status, "redirect": location }),
            );
        }
        head.headers
            .push(("content-type".to_owned(), FLIGHT_TYPE.to_owned()));
    }
    // PPR: a rota tem shell. Esta resposta segue inteira (SSR), e o shell é
    // pré-renderizado em segundo plano para as próximas.
    if let Some(directive) = ppr::take_directive(&mut head.headers)
        && let Some(ppr) = app.ppr.as_ref()
        && head.status == 200
        && !extra.flight
        && !draft
    {
        ppr.learn(app, &url, &directive);
        if session.is_none()
            && let Some(warm) = app.warm.as_ref()
        {
            warm.record(&isr::canonical_url(&url, &directive.query), headers);
        }
    }
    let directive = isr::take_directive(&mut head.headers);
    if let Some((_, csp)) = csp {
        // Antes da cópia do ISR: a página guardada leva a CSP do seu nonce.
        head.headers.push(csp);
    }
    // Copia o HTML enquanto envia, para guardar no fim se a página pediu ISR.
    let mut tee = match (isr, directive) {
        (Some(isr), Some(directive)) if head.status == 200 => {
            let tee = isr.start_capture(app, &url, &rendered, directive, &head);
            if let (Some(tee), Some(warm)) = (tee.as_ref(), app.warm.as_ref()) {
                warm.record(tee.url(), headers);
            }
            tee
        }
        _ => None,
    };
    let first = ready.join();

    // Compressão: negociada pelo Accept-Encoding; nunca em cima de um corpo
    // que o app já declarou comprimido.
    let compression = &app.options.compression;
    let encoding = if compression.enabled
        && !head
            .headers
            .iter()
            .any(|(name, _)| name == "content-encoding")
    {
        compress::negotiate(header_str(headers, header::ACCEPT_ENCODING))
    } else {
        None
    };
    let mut used = None;
    let mut response = if complete {
        if let Some(tee) = tee.take() {
            // Corpo completo: o cache e a resposta compartilham os mesmos bytes.
            tee.complete(first.clone());
        }
        drop(guard);
        // Corpo pequeno: comprimir custa mais do que economiza.
        let body = match encoding.filter(|_| first.len() >= compression.min_bytes) {
            Some(encoding) => match compress::compress_all(encoding, compression, &first) {
                Ok(compressed) => {
                    used = Some(encoding);
                    compressed
                }
                Err(error) => {
                    tracing::warn!(%error, "compressão falhou: resposta sem compressão");
                    first
                }
            },
            None => first,
        };
        Response::new(Body::from(body))
    } else {
        if let Some(tee) = tee.as_mut() {
            tee.push(&first);
        }
        let body = stream_body(first, stream, tee, guard);
        match encoding.map(|e| (e, compress::Encoder::new(e, compression))) {
            Some((encoding, Ok(encoder))) => {
                used = Some(encoding);
                Response::new(Body::from_stream(compress::compress_stream(body, encoder)))
            }
            _ => Response::new(Body::from_stream(body)),
        }
    };
    apply_head(&mut response, head.status, &head.headers);
    if compression.enabled {
        let out = response.headers_mut();
        out.append(header::VARY, HeaderValue::from_static("accept-encoding"));
        if let Some(encoding) = used {
            out.insert(
                header::CONTENT_ENCODING,
                HeaderValue::from_static(encoding.header()),
            );
        }
    }
    if app.isr.is_some() {
        response
            .headers_mut()
            .insert("x-oxact-cache", HeaderValue::from_static("MISS"));
    }
    if draft {
        draft::private_response(&mut response);
    }
    response
}

/// A resposta comum de um bloco não precisa alocar o vetor de blocos.
#[derive(Default)]
struct ReadyBody {
    first: Option<Bytes>,
    rest: Vec<Bytes>,
}

impl ReadyBody {
    fn push(&mut self, chunk: Bytes) {
        if self.first.is_none() {
            self.first = Some(chunk);
        } else {
            self.rest.push(chunk);
        }
    }

    fn join(self) -> Bytes {
        let first = self.first.unwrap_or_default();
        if self.rest.is_empty() {
            return first;
        }
        let len = first.len() + self.rest.iter().map(Bytes::len).sum::<usize>();
        let mut out = bytes::BytesMut::with_capacity(len);
        out.extend_from_slice(&first);
        for chunk in self.rest {
            out.extend_from_slice(&chunk);
        }
        out.freeze()
    }
}

#[test]
fn ready_body_reuses_single_chunk_and_preserves_order() {
    assert!(ReadyBody::default().join().is_empty());
    let first = Bytes::from_static(b"ab");
    let mut body = ReadyBody::default();
    body.push(first.clone());
    assert_eq!(body.join().as_ptr(), first.as_ptr());
    let mut body = ReadyBody::default();
    body.push(first);
    body.push(Bytes::new());
    body.push(Bytes::from_static(b"cd"));
    assert_eq!(body.join(), "abcd");
}

/// Corpo em streaming: o que já chegou e o resto, conforme o React escreve.
/// O guard do ISR vive até o fim do corpo: só então quem espera é liberado.
fn stream_body(
    first: Bytes,
    stream: oxact_runtime::RenderStream,
    tee: Option<isr::Capture>,
    guard: Option<isr::RenderGuard>,
) -> impl futures::Stream<Item = Result<Bytes, std::io::Error>> {
    let rest = futures::stream::unfold(
        (stream, tee, guard),
        |(mut stream, mut tee, guard)| async move {
            loop {
                return match stream.next().await {
                    Some(Ok(Output::Chunk(chunk))) => {
                        if let Some(tee) = tee.as_mut() {
                            tee.push(&chunk);
                        }
                        Some((Ok::<_, std::io::Error>(chunk), (stream, tee, guard)))
                    }
                    Some(Ok(Output::Head(_))) => {
                        tracing::warn!(
                            "status/headers definidos depois do primeiro byte: ignorados"
                        );
                        continue;
                    }
                    Some(Err(error)) => {
                        tracing::error!(%error, "erro durante o streaming do SSR");
                        // Resposta incompleta nunca vai para o cache.
                        Some((Err(std::io::Error::other(error.0)), (stream, None, guard)))
                    }
                    None => {
                        if let Some(tee) = tee.take() {
                            tee.finish();
                        }
                        drop(guard);
                        None
                    }
                };
            }
        },
    );
    futures::StreamExt::chain(
        futures::stream::once(async move { Ok::<_, std::io::Error>(first) }),
        rest,
    )
}

/// Status, `content-type` e headers já validados pelo runtime.
fn apply_head(response: &mut Response, status: u16, extra: &[(String, String)]) {
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    for (name, value) in extra {
        // O runtime já validou nome (allowlist) e valor (sem CR/LF).
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            // `content-type` só vem do próprio Rust (Flight): troca o padrão.
            if name == header::CONTENT_TYPE {
                headers.insert(name, value);
            } else {
                headers.append(name, value);
            }
        }
    }
}

fn internal_error(message: &str) -> Response {
    tracing::error!(%message, "falha no SSR");
    // Detalhes do erro ficam só no log, nunca na resposta.
    (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response()
}
