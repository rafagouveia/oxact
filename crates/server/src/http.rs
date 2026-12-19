//! Conexões HTTP/1 servidas direto pelo hyper.
//!
//! GET/HEAD de páginas e arquivos (o caminho quente) vão direto para o SSR ou
//! para os arquivos em memória; o resto (actions, dados) passa pelo `Router`
//! do axum. Medido num núcleo: hyper puro ~104 mil req/s, Router do axum
//! servido pelo `axum::serve` ~90 mil.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request};
use axum::response::Response;
use hyper::body::Incoming;
use hyper_util::rt::{TokioIo, TokioTimer};
use tower::Service as _;

use crate::App;

/// Tempo para o cliente mandar os headers (contra conexões que nunca falam).
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
/// Encerramento num handoff, fase 1: as respostas saem com `Connection:
/// close` e cada conexão fecha depois da sua. Quem está ocioso tem esse tempo
/// para mandar a próxima requisição (e recebê-la com `close`) antes da fase 2;
/// ao reconectar, cai na instância nova. Num SIGTERM comum não há para onde
/// reconectar: a fase 2 começa já.
const DRAIN_GRACE: Duration = Duration::from_secs(2);
/// Fase 2: o hyper fecha as ociosas e espera as que estão no meio de uma
/// resposta (ex.: SSE) até este prazo.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub(crate) struct Http {
    /// Vive até o fim do processo. Uma referência `'static` em vez de um
    /// `Arc` clonado por requisição: o contador do `Arc` é um atômico
    /// compartilhado por todas as threads e vira disputa de cache entre núcleos.
    app: &'static Arc<App>,
    router: Router,
    /// Encerrando: toda resposta leva `Connection: close`.
    draining: &'static AtomicBool,
}

impl Http {
    pub(crate) fn new(app: Arc<App>) -> Self {
        let router = crate::app_router(Arc::clone(&app));
        Self {
            app: Box::leak(Box::new(app)),
            router,
            draining: Box::leak(Box::new(AtomicBool::new(false))),
        }
    }

    /// Serve conexões de `listener` até `shutdown`; depois drena as abertas
    /// (fase 1: `Connection: close` em cada resposta; fase 2: fecha as
    /// ociosas e espera as ativas) e fecha os WebSockets com 1001.
    pub(crate) async fn serve(
        self,
        listener: tokio::net::TcpListener,
        shutdown: impl Future<Output = ()>,
    ) {
        let mut builder = hyper::server::conn::http1::Builder::new();
        builder
            .timer(TokioTimer::new())
            .header_read_timeout(HEADER_TIMEOUT);
        // Cada conexão segura um `done`; o `recv` volta `None` quando todas
        // fecharam.
        let (done, mut all_done) = tokio::sync::mpsc::channel::<()>(1);
        let (stop, stopped) = tokio::sync::watch::channel(false);
        tokio::pin!(shutdown);
        loop {
            let (tcp, peer) = tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok(accepted) => accepted,
                    Err(error) => {
                        // Ex.: limite de arquivos abertos. Espera e tenta de novo.
                        tracing::warn!(%error, "falha ao aceitar conexão");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                },
                () = &mut shutdown => break,
            };
            // Sem TCP_NODELAY, os pedaços do streaming esperam o ACK atrasado
            // do cliente (Nagle + delayed ACK) e somam ~40 ms de latência.
            if let Err(error) = tcp.set_nodelay(true) {
                tracing::warn!(%error, "não foi possível ligar TCP_NODELAY");
            }
            let service = Connection {
                http: self.clone(),
                peer,
            };
            // `with_upgrades`: o 101 do WebSocket solta o socket para `ws`.
            let connection = builder
                .serve_connection(TokioIo::new(tcp), service)
                .with_upgrades();
            let done = done.clone();
            let mut stopped = stopped.clone();
            tokio::spawn(async move {
                tokio::pin!(connection);
                tokio::select! {
                    _ = connection.as_mut() => {}
                    () = async { let _ = stopped.wait_for(|stop| *stop).await; } => {
                        connection.as_mut().graceful_shutdown();
                        let _ = connection.await;
                    }
                }
                drop(done);
            });
        }
        drop(listener);
        drop(done);
        // A instância nova (handoff) já aceita no mesmo socket; os WebSockets
        // reconectam nela.
        self.app.ws.shutdown();
        self.draining.store(true, Ordering::Release);
        if self.app.handoff_drain.load(Ordering::Acquire) {
            let _ = tokio::time::timeout(DRAIN_GRACE, all_done.recv()).await;
        }
        let _ = stop.send(true);
        if tokio::time::timeout(SHUTDOWN_TIMEOUT, all_done.recv())
            .await
            .is_err()
        {
            tracing::warn!("conexões HTTP não terminaram no prazo do encerramento");
        }
    }
}

struct Connection {
    http: Http,
    peer: SocketAddr,
}

type BoxFuture = Pin<Box<dyn Future<Output = Result<Response, Infallible>> + Send>>;

impl hyper::service::Service<Request<Incoming>> for Connection {
    type Response = Response;
    type Error = Infallible;
    type Future = BoxFuture;

    fn call(&self, request: Request<Incoming>) -> Self::Future {
        Box::pin(self.http.respond(request.map(Body::new), self.peer))
    }
}

impl Http {
    /// Uma requisição, do início ao fim: os headers de segurança valem para
    /// todas as respostas, inclusive erros e arquivos estáticos.
    pub(crate) fn respond(
        &self,
        mut request: Request<Body>,
        peer: SocketAddr,
    ) -> impl Future<Output = Result<Response, Infallible>> + Send + 'static {
        let app = self.app;
        let draining = self.draining;
        let hot = (request.method() == Method::GET || request.method() == Method::HEAD)
            && !request.uri().path().starts_with("/_oxact/");
        let router = (!hot).then(|| self.router.clone());
        // Rotação, renovação ou revogação da sessão: decidido antes de a
        // requisição seguir (`crate::sessions`). Sem nada disso ligado, não lê
        // nem o cookie.
        let session_cookie = crate::sessions::refresh(&app.security, request.headers());
        // Telemetria, log de acesso e o tempo por rota do MCP do dev
        // (desligados: só esta checagem).
        let observed = crate::observe::active(app)
            .then(|| crate::observe::Observed::start(app, &request, peer));
        async move {
            let work = async move {
                Ok::<_, Infallible>(match router {
                    None => crate::serve_page(app, request, Some(peer.ip())).await,
                    Some(_) if app.rate_limited(peer.ip(), request.headers()) => {
                        crate::actions::rate_limited()
                    }
                    Some(mut router) => {
                        request.extensions_mut().insert(ConnectInfo(peer));
                        router.call(request).await?
                    }
                })
            };
            let mut response = match &observed {
                None => work.await?,
                Some(observed) => {
                    tracing::Instrument::instrument(work, observed.span.clone()).await?
                }
            };
            app.headers.apply(response.headers_mut());
            if draining.load(Ordering::Relaxed)
                && response.status() != axum::http::StatusCode::SWITCHING_PROTOCOLS
            {
                response.headers_mut().insert(
                    axum::http::header::CONNECTION,
                    axum::http::HeaderValue::from_static("close"),
                );
            }
            if let Some(cookie) = session_cookie {
                crate::sessions::apply(&mut response, cookie);
            }
            Ok(match observed {
                None => response,
                Some(observed) => observed.finish(response),
            })
        }
    }
}
