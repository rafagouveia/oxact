//! WebSocket nativo (Fase 15): `export const WEBSOCKET = { open, message,
//! close, error }` num `route.ts`.
//!
//! O Rust guarda as conexões, os tópicos e o `ws.data` de cada uma; o isolate
//! só roda nos eventos (abriu, chegou mensagem, fechou), com prazo por evento.
//! Conexão parada não custa nada ao JS.
//!
//! Antes do upgrade, em Rust: handshake válido, origem (contra
//! cross-site WebSocket hijacking), policy da rota (sessão), rate limit de
//! conexões por IP, teto de conexões por IP e por rota. Depois: tamanho
//! máximo de frame e de mensagem, rate limit de mensagens por conexão,
//! sessão revogada ou expirada derruba a conexão, e backpressure na saída.
//!
//! **Qualquer isolate** atende os eventos de uma conexão: o estado dela fica
//! no Rust (`ws.data`, tópicos), não na memória de um isolate, porque um
//! isolate pode ser recriado (watchdog, limite de heap) e, no dev, o módulo
//! muda a cada HMR. Na prática há afinidade fraca: no modo HTTP na thread do
//! isolate (ADR-0012), a conexão vive na thread que a aceitou e os eventos vão
//! para o isolate local enquanto ele não estiver bem mais ocupado que os
//! outros.

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use base64::Engine as _;
use futures::{SinkExt as _, StreamExt as _};
use hyper_util::rt::TokioIo;
use oxact_runtime::{Realtime, WsMessage};
use oxact_security::{Quota, Session};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, watch};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};

use crate::App;

/// Espera pelo eco do close do cliente antes de soltar a conexão.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(3);
/// `ws.data` máximo (JSON).
const MAX_DATA_BYTES: usize = 64 * 1024;

// ---------------------------------------------------------------------------
// Opções (vêm do manifest de rotas)
// ---------------------------------------------------------------------------

/// O que o `WEBSOCKET` de um `route.ts` declara (fora os handlers).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct WsOptions {
    /// Bytes de uma mensagem (e de um frame). Padrão: 64 KiB.
    pub max_payload: usize,
    /// Segundos sem nada do cliente (nem pong) até fechar. Padrão: 120.
    pub idle_timeout: f64,
    /// Mensagens por conexão. Padrão: 100 por segundo.
    pub message_rate_limit: Option<Quota>,
    /// Conexões abertas ao mesmo tempo por IP nesta rota. Padrão: 128.
    pub max_connections_per_ip: usize,
    /// Conexões abertas nesta rota (todo o processo). Padrão: 10 000.
    pub max_connections: usize,
    /// Prazo de cada evento no isolate, em segundos. Padrão: 10.
    pub timeout: f64,
    /// Origens aceitas além da própria (`https://app.exemplo.com`; `*` libera
    /// todas).
    pub origins: Vec<String>,
    /// Subprotocolos aceitos (`Sec-WebSocket-Protocol`), em ordem de
    /// preferência do servidor.
    pub protocols: Vec<String>,
    /// Bytes na fila de saída de uma conexão; acima disso ela é fechada
    /// (1013). Padrão: 1 MiB.
    pub backpressure_limit: usize,
}

impl Default for WsOptions {
    fn default() -> Self {
        Self {
            max_payload: 64 * 1024,
            idle_timeout: 120.0,
            message_rate_limit: Some(Quota {
                max: 100,
                per_seconds: 1,
            }),
            max_connections_per_ip: 128,
            max_connections: 10_000,
            timeout: 10.0,
            origins: Vec::new(),
            protocols: Vec::new(),
            backpressure_limit: 1024 * 1024,
        }
    }
}

impl WsOptions {
    fn max_payload(&self) -> usize {
        self.max_payload.clamp(125, 16 * 1024 * 1024)
    }

    fn idle(&self) -> Duration {
        secs(self.idle_timeout, 120.0).clamp(Duration::from_secs(5), Duration::from_secs(86_400))
    }

    fn event_timeout(&self) -> Duration {
        secs(self.timeout, 10.0).clamp(Duration::from_millis(50), Duration::from_secs(300))
    }
}

fn secs(value: f64, default: f64) -> Duration {
    let value = if value.is_finite() && value > 0.0 {
        value
    } else {
        default
    };
    Duration::from_secs_f64(value)
}

// ---------------------------------------------------------------------------
// Hub: as conexões e os tópicos do processo
// ---------------------------------------------------------------------------

enum Outbound {
    Message(Message, usize),
    Close(u16, String),
}

struct Conn {
    tx: mpsc::UnboundedSender<Outbound>,
    /// Bytes na fila de saída (backpressure).
    queued: AtomicUsize,
    limit: usize,
    topics: Mutex<HashSet<String>>,
    /// Um close já foi pedido: nada mais sai.
    closing: AtomicBool,
    close_requested: Notify,
}

impl Conn {
    fn push(&self, message: Message) -> Result<(), ()> {
        if self.closing.load(Ordering::Acquire) {
            return Err(());
        }
        let len = message.len();
        if self.queued.fetch_add(len, Ordering::AcqRel) + len > self.limit {
            self.queued.fetch_sub(len, Ordering::AcqRel);
            return Err(());
        }
        self.tx
            .send(Outbound::Message(message, len))
            .map_err(|_| ())
    }

    fn close(&self, code: u16, reason: String) {
        if self.closing.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.tx.send(Outbound::Close(code, reason));
        self.close_requested.notify_one();
    }
}

/// Números do WebSocket (testes e logs).
#[derive(Debug, Default)]
pub(crate) struct WsStats {
    pub accepted: AtomicU64,
    pub rejected: AtomicU64,
    pub messages_in: AtomicU64,
    pub messages_out: AtomicU64,
    pub dropped_backpressure: AtomicU64,
}

pub(crate) struct Hub {
    conns: RwLock<HashMap<u64, Arc<Conn>>>,
    topics: RwLock<HashMap<String, HashSet<u64>>>,
    /// Conexões abertas por (rota, IP) e por rota.
    per_ip: Mutex<HashMap<(String, IpAddr), usize>>,
    per_route: Mutex<HashMap<String, usize>>,
    next_id: AtomicU64,
    open: AtomicUsize,
    all_closed: Notify,
    shutdown: watch::Sender<bool>,
    pub stats: WsStats,
    /// Com Redis, o `publish` chega também às outras réplicas.
    bus: std::sync::OnceLock<crate::replicas::WsBus>,
}

impl Default for Hub {
    fn default() -> Self {
        Self {
            conns: RwLock::default(),
            topics: RwLock::default(),
            per_ip: Mutex::default(),
            per_route: Mutex::default(),
            next_id: AtomicU64::new(1),
            open: AtomicUsize::new(0),
            all_closed: Notify::new(),
            shutdown: watch::channel(false).0,
            stats: WsStats::default(),
            bus: std::sync::OnceLock::new(),
        }
    }
}

/// Uma vaga ocupada no hub; solta a vaga (e os tópicos) ao cair.
struct Slot {
    hub: Arc<Hub>,
    id: u64,
    route: String,
    ip: IpAddr,
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.hub.unregister(self.id, &self.route, self.ip);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Hub {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub(crate) fn set_bus(&self, bus: crate::replicas::WsBus) {
        let _ = self.bus.set(bus);
    }

    /// Entrega às conexões deste processo inscritas em `topic`.
    pub(crate) fn publish_local(
        &self,
        topic: &str,
        message: WsMessage,
        except: Option<u64>,
    ) -> usize {
        let targets: Vec<Arc<Conn>> = {
            let topics = self.topics.read().unwrap_or_else(|e| e.into_inner());
            let Some(ids) = topics.get(topic) else {
                return 0;
            };
            let conns = self.conns.read().unwrap_or_else(|e| e.into_inner());
            ids.iter()
                .filter(|id| Some(**id) != except)
                .filter_map(|id| conns.get(id).cloned())
                .collect()
        };
        // Texto ou bytes compartilhados: o mesmo buffer vai para todos.
        let message = to_message(message);
        targets
            .iter()
            .filter(|conn| self.deliver(conn, message.clone()))
            .count()
    }

    pub(crate) fn open_connections(&self) -> usize {
        self.open.load(Ordering::Acquire)
    }

    fn closing(&self) -> bool {
        *self.shutdown.borrow()
    }

    /// Reserva uma vaga (limites por IP e por rota) antes do 101.
    fn reserve(
        self: &Arc<Self>,
        route: &str,
        ip: IpAddr,
        options: &WsOptions,
    ) -> Result<(Slot, Arc<Conn>, mpsc::UnboundedReceiver<Outbound>), StatusCode> {
        if self.closing() {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        {
            let mut per_route = lock(&self.per_route);
            let mut per_ip = lock(&self.per_ip);
            let route_count = per_route.entry(route.to_owned()).or_default();
            let ip_count = per_ip.entry((route.to_owned(), ip)).or_default();
            if *route_count >= options.max_connections.max(1) {
                return Err(StatusCode::SERVICE_UNAVAILABLE);
            }
            if *ip_count >= options.max_connections_per_ip.max(1) {
                return Err(StatusCode::TOO_MANY_REQUESTS);
            }
            *route_count += 1;
            *ip_count += 1;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::unbounded_channel();
        let conn = Arc::new(Conn {
            tx,
            queued: AtomicUsize::new(0),
            limit: options.backpressure_limit.max(1024),
            topics: Mutex::default(),
            closing: AtomicBool::new(false),
            close_requested: Notify::new(),
        });
        self.conns
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, Arc::clone(&conn));
        self.open.fetch_add(1, Ordering::AcqRel);
        let slot = Slot {
            hub: Arc::clone(self),
            id,
            route: route.to_owned(),
            ip,
        };
        Ok((slot, conn, rx))
    }

    fn unregister(&self, id: u64, route: &str, ip: IpAddr) {
        let conn = self
            .conns
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        if let Some(conn) = conn {
            let topics: Vec<String> = lock(&conn.topics).drain().collect();
            if !topics.is_empty() {
                let mut all = self.topics.write().unwrap_or_else(|e| e.into_inner());
                for topic in topics {
                    if let Some(set) = all.get_mut(&topic) {
                        set.remove(&id);
                        if set.is_empty() {
                            all.remove(&topic);
                        }
                    }
                }
            }
        }
        {
            let mut per_route = lock(&self.per_route);
            if let Some(count) = per_route.get_mut(route) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    per_route.remove(route);
                }
            }
            let mut per_ip = lock(&self.per_ip);
            let key = (route.to_owned(), ip);
            if let Some(count) = per_ip.get_mut(&key) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    per_ip.remove(&key);
                }
            }
        }
        if self.open.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.all_closed.notify_waiters();
        }
    }

    fn get(&self, id: u64) -> Option<Arc<Conn>> {
        self.conns
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .cloned()
    }

    fn deliver(&self, conn: &Conn, message: Message) -> bool {
        match conn.push(message) {
            Ok(()) => {
                self.stats.messages_out.fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(()) => {
                if !conn.closing.load(Ordering::Acquire) {
                    // Cliente lento: a fila estourou. Fecha em vez de crescer
                    // sem limite (ou descartar em silêncio).
                    self.stats
                        .dropped_backpressure
                        .fetch_add(1, Ordering::Relaxed);
                    conn.close(1013, "backpressure".into());
                }
                false
            }
        }
    }

    /// Fecha todas as conexões com 1001 (going away): SIGTERM ou handoff.
    pub(crate) fn shutdown(&self) {
        if self.shutdown.send_replace(true) {
            return;
        }
        let conns: Vec<Arc<Conn>> = self
            .conns
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        if !conns.is_empty() {
            tracing::info!(conexoes = conns.len(), "fechando WebSockets (1001)");
        }
        for conn in conns {
            conn.close(1001, "going away".into());
        }
    }

    /// Espera as conexões fecharem (e o `close` do JS rodar), até `timeout`.
    pub(crate) async fn drain(&self, timeout: Duration) {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.all_closed.notified();
            if self.open_connections() == 0 {
                return;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                tracing::warn!(
                    abertas = self.open_connections(),
                    "WebSockets não fecharam no prazo"
                );
                return;
            }
        }
    }
}

fn to_message(message: WsMessage) -> Message {
    match message {
        WsMessage::Text(text) => Message::Text(text.into()),
        WsMessage::Binary(bytes) => Message::Binary(bytes),
    }
}

impl Realtime for Hub {
    fn send(&self, conn: u64, message: WsMessage) -> bool {
        match self.get(conn) {
            Some(target) => self.deliver(&target, to_message(message)),
            None => false,
        }
    }

    fn close(&self, conn: u64, code: u16, reason: String) {
        if let Some(target) = self.get(conn) {
            let code = if (1000..=4999).contains(&code) && !matches!(code, 1004..=1006 | 1015) {
                code
            } else {
                1000
            };
            // A razão cabe num frame de controle (123 bytes).
            let mut reason = reason;
            while reason.len() > 123 {
                reason.pop();
            }
            target.close(code, reason);
        }
    }

    fn subscribe(&self, conn: u64, topic: &str) -> bool {
        let Some(target) = self.get(conn) else {
            return false;
        };
        if topic.is_empty() || topic.len() > 256 {
            return false;
        }
        lock(&target.topics).insert(topic.to_owned());
        self.topics
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .entry(topic.to_owned())
            .or_default()
            .insert(conn);
        // A conexão pode ter caído entre o `get` e a inscrição.
        if self.get(conn).is_none() {
            self.unsubscribe(conn, topic);
            return false;
        }
        true
    }

    fn unsubscribe(&self, conn: u64, topic: &str) -> bool {
        if let Some(target) = self.get(conn) {
            lock(&target.topics).remove(topic);
        }
        let mut all = self.topics.write().unwrap_or_else(|e| e.into_inner());
        let Some(set) = all.get_mut(topic) else {
            return false;
        };
        let removed = set.remove(&conn);
        if set.is_empty() {
            all.remove(topic);
        }
        removed
    }

    /// Neste processo e, com Redis, nas outras réplicas (a contagem é só a
    /// local).
    fn publish(&self, topic: &str, message: WsMessage, except: Option<u64>) -> usize {
        if let Some(bus) = self.bus.get() {
            bus.send(topic, &message);
        }
        self.publish_local(topic, message, except)
    }

    fn subscribers(&self, topic: &str) -> usize {
        self.topics
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(topic)
            .map_or(0, HashSet::len)
    }
}

// ---------------------------------------------------------------------------
// Upgrade: o portão de segurança e o 101
// ---------------------------------------------------------------------------

/// A requisição pede upgrade para WebSocket?
pub(crate) fn is_upgrade(headers: &HeaderMap) -> bool {
    let has = |name: header::HeaderName, token: &str| {
        headers.get_all(name).iter().any(|value| {
            value.to_str().is_ok_and(|v| {
                v.split(',')
                    .any(|part| part.trim().eq_ignore_ascii_case(token))
            })
        })
    };
    has(header::UPGRADE, "websocket") && has(header::CONNECTION, "upgrade")
}

fn reject(status: StatusCode, message: &'static str) -> Response {
    let mut response = Response::new(Body::from(message));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// A origem do navegador é a própria (ou uma liberada). Sem `Origin` (cliente
/// que não é navegador), passa: o ataque que isto barra depende do navegador
/// mandar os cookies da vítima.
pub(crate) fn origin_allowed(headers: &HeaderMap, allowed: &[String]) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    if allowed
        .iter()
        .any(|o| o == "*" || o.trim_end_matches('/').eq_ignore_ascii_case(origin))
    {
        return true;
    }
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .is_some_and(|origin_host| origin_host.eq_ignore_ascii_case(host))
}

/// Primeiro subprotocolo da lista do servidor que o cliente pediu.
fn choose_protocol(headers: &HeaderMap, supported: &[String]) -> Option<String> {
    let requested: Vec<String> = headers
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|p| p.trim().to_owned())
        .filter(|p| !p.is_empty())
        .collect();
    supported
        .iter()
        .find(|p| requested.iter().any(|r| r == *p))
        .cloned()
}

/// Uma rota com `WEBSOCKET` que casou.
pub(crate) struct WsRoute<'a> {
    pub options: &'a WsOptions,
    /// O caminho de exibição da rota (`api/chat/[]`): limites e rate limit.
    pub key: &'a str,
    /// Rate limit de conexões por IP (o `rateLimit` da rota, ou o da config).
    pub rate_limit: Option<Quota>,
}

/// O portão (o que vier antes já foi checado pela borda: redirects, proxy e
/// a policy da rota) e o 101. A conexão segue numa tarefa própria.
#[allow(clippy::too_many_arguments)]
pub(crate) fn upgrade(
    app: &Arc<App>,
    route: WsRoute<'_>,
    parts: &mut Parts,
    headers: &HeaderMap,
    url: String,
    session: Option<Session>,
    ip: IpAddr,
    js_headers: String,
) -> Response {
    let hub = &app.ws;
    let span = crate::observe::span("ws.upgrade", route.key);
    let _entered = span.enter();
    let refuse = |status, message| {
        hub.stats.rejected.fetch_add(1, Ordering::Relaxed);
        crate::observe::outcome(&span, "refused", None);
        reject(status, message)
    };
    if parts.method != axum::http::Method::GET {
        return refuse(StatusCode::METHOD_NOT_ALLOWED, "WebSocket: use GET");
    }
    if headers
        .get(header::SEC_WEBSOCKET_VERSION)
        .and_then(|v| v.to_str().ok())
        != Some("13")
    {
        let mut response = refuse(StatusCode::UPGRADE_REQUIRED, "WebSocket: versão 13");
        response.headers_mut().insert(
            header::SEC_WEBSOCKET_VERSION,
            HeaderValue::from_static("13"),
        );
        return response;
    }
    let Some(key) = headers
        .get(header::SEC_WEBSOCKET_KEY)
        .filter(|k| k.len() == 24)
    else {
        return refuse(
            StatusCode::BAD_REQUEST,
            "WebSocket: Sec-WebSocket-Key inválida",
        );
    };
    if !origin_allowed(headers, &route.options.origins) {
        tracing::warn!(%ip, route = route.key, "WebSocket de outra origem recusado");
        return refuse(StatusCode::FORBIDDEN, "Forbidden");
    }
    if let Some(quota) = route.rate_limit
        && !app
            .security
            .rate
            .check(&format!("ws:/{}", route.key), quota, ip)
    {
        let mut response = refuse(StatusCode::TOO_MANY_REQUESTS, "Too Many Requests");
        response.headers_mut().insert(
            header::RETRY_AFTER,
            HeaderValue::from(quota.per_seconds.max(1)),
        );
        return response;
    }
    let Some(on_upgrade) = parts.extensions.remove::<hyper::upgrade::OnUpgrade>() else {
        // Sem conexão por baixo (ex.: chamada direta nos testes).
        return refuse(StatusCode::UPGRADE_REQUIRED, "WebSocket indisponível");
    };
    let (slot, conn, outbound) = match hub.reserve(route.key, ip, route.options) {
        Ok(reserved) => reserved,
        Err(status) => {
            return refuse(
                status,
                if status == StatusCode::TOO_MANY_REQUESTS {
                    "Too Many Requests"
                } else {
                    "Service Unavailable"
                },
            );
        }
    };
    hub.stats.accepted.fetch_add(1, Ordering::Relaxed);
    crate::observe::outcome(&span, "accepted", None);
    let protocol = choose_protocol(headers, &route.options.protocols);
    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());

    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let out = response.headers_mut();
    out.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
    out.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    if let Ok(accept) = HeaderValue::from_str(&accept) {
        out.insert(header::SEC_WEBSOCKET_ACCEPT, accept);
    }
    if let Some(protocol) = &protocol
        && let Ok(value) = HeaderValue::from_str(protocol)
    {
        out.insert(header::SEC_WEBSOCKET_PROTOCOL, value);
    }

    let context = Connection {
        app: Arc::clone(app),
        id: slot.id,
        url,
        session,
        protocol,
        headers: js_headers,
        options: route.options.clone(),
        conn,
    };
    tokio::spawn(async move {
        match on_upgrade.await {
            Ok(upgraded) => context.run(upgraded, outbound).await,
            Err(error) => tracing::debug!(%error, "upgrade do WebSocket falhou"),
        }
        drop(slot);
    });
    response
}

// ---------------------------------------------------------------------------
// Uma conexão
// ---------------------------------------------------------------------------

struct Connection {
    app: Arc<App>,
    id: u64,
    url: String,
    session: Option<Session>,
    protocol: Option<String>,
    /// Headers da requisição de upgrade (filtrados), só para o `open`.
    headers: String,
    options: WsOptions,
    conn: Arc<Conn>,
}

/// Janela fixa do rate limit de mensagens.
struct Window {
    started: Instant,
    count: u32,
}

impl Window {
    fn allow(&mut self, quota: Quota) -> bool {
        let per = Duration::from_secs(u64::from(quota.per_seconds.max(1)));
        if self.started.elapsed() >= per {
            self.started = Instant::now();
            self.count = 0;
        }
        self.count += 1;
        self.count <= quota.max
    }
}

/// Como a conexão terminou, para o `close` do JS.
struct Ending {
    code: u16,
    reason: String,
}

impl Connection {
    fn base(&self, event: &str, data: &Value) -> Value {
        json!({
            "event": event,
            "id": self.id,
            "url": self.url,
            "session": self.session.as_ref().map(crate::actions::session_view),
            "protocol": self.protocol,
            "data": data,
        })
    }

    /// Um evento no isolate, com prazo. `Err` com o código de close.
    async fn event(&self, payload: Value, data: &mut Value) -> Result<(), (u16, &'static str)> {
        let timeout = self.options.event_timeout();
        let kind = match payload.get("event").and_then(Value::as_str) {
            Some("open") => "ws.open",
            Some("close") => "ws.close",
            _ => "ws.message",
        };
        let span = crate::observe::root(kind, self.url.split('?').next().unwrap_or(""));
        let result =
            tracing::Instrument::instrument(self.event_inner(payload, data, timeout), span.clone())
                .await;
        match &result {
            Ok(()) => crate::observe::outcome(&span, "ok", None),
            Err((_, reason)) => crate::observe::outcome(&span, "closed", Some(reason)),
        }
        result
    }

    async fn event_inner(
        &self,
        payload: Value,
        data: &mut Value,
        timeout: Duration,
    ) -> Result<(), (u16, &'static str)> {
        let reply =
            match tokio::time::timeout(timeout, self.app.pool.invoke("oxact:ws", payload)).await {
                Ok(Ok(reply)) => reply,
                Ok(Err(error)) => {
                    tracing::error!(%error, url = %self.url, "WebSocket: evento falhou");
                    return Err((1011, "internal error"));
                }
                Err(_) => {
                    tracing::error!(
                        url = %self.url,
                        ms = timeout.as_millis() as u64,
                        "WebSocket: evento passou do prazo"
                    );
                    return Err((1011, "timeout"));
                }
            };
        if let Some(new) = reply.get("data") {
            if new.to_string().len() > MAX_DATA_BYTES {
                tracing::error!(url = %self.url, "WebSocket: ws.data maior que 64 KiB");
                return Err((1011, "internal error"));
            }
            *data = new.clone();
        }
        if reply.get("ok").and_then(Value::as_bool) == Some(false) {
            return Err((1011, "internal error"));
        }
        Ok(())
    }

    /// A sessão foi revogada ou expirou desde o upgrade?
    fn session_gone(&self) -> bool {
        let Some(session) = &self.session else {
            return false;
        };
        let now = crate::actions::now();
        session.expires_at <= now || self.app.security.revocations.is_revoked(session, now)
    }

    async fn run(
        self,
        upgraded: hyper::upgrade::Upgraded,
        outbound: mpsc::UnboundedReceiver<Outbound>,
    ) {
        let max = self.options.max_payload();
        // Buffers pequenos (o padrão do tungstenite é 128 KiB de leitura e
        // 128 KiB de escrita): conexão parada custa pouco, e eles crescem
        // quando chega uma mensagem grande.
        let config = WebSocketConfig::default()
            .read_buffer_size(4 * 1024)
            .write_buffer_size(4 * 1024)
            .max_message_size(Some(max))
            .max_frame_size(Some(max));
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config))
                .await;
        let (sink, mut stream) = socket.split();
        let writer = tokio::spawn(write_loop(sink, outbound, Arc::clone(&self.conn)));

        let mut data = Value::Null;
        let mut ending: Option<Ending> = None;
        let mut open = self.base("open", &data);
        open["headers"] = Value::String(self.headers.clone());
        if let Err((code, reason)) = self.event(open, &mut data).await {
            self.conn.close(code, reason.into());
        }

        let idle = self.options.idle();
        let mut ping = tokio::time::interval(idle / 3);
        ping.reset();
        let mut last_seen = Instant::now();
        let mut window = Window {
            started: Instant::now(),
            count: 0,
        };
        let mut shutdown = self.app.ws.shutdown.subscribe();
        // Depois de um close do servidor: espera o eco do cliente até o prazo.
        let mut close_deadline: Option<tokio::time::Instant> = None;
        if self.conn.closing.load(Ordering::Acquire) {
            close_deadline = Some(tokio::time::Instant::now() + CLOSE_TIMEOUT);
        }
        let mut shutting_down = *shutdown.borrow();
        if shutting_down {
            self.conn.close(1001, "going away".into());
        }

        loop {
            let deadline = close_deadline;
            let frame = tokio::select! {
                frame = stream.next() => frame,
                _ = ping.tick() => {
                    if last_seen.elapsed() > idle {
                        self.conn.close(1000, "idle timeout".into());
                    } else if !self.conn.closing.load(Ordering::Acquire) {
                        let _ = self.conn.tx.send(Outbound::Message(Message::Ping(Default::default()), 0));
                    }
                    if close_deadline.is_none() && self.conn.closing.load(Ordering::Acquire) {
                        close_deadline = Some(tokio::time::Instant::now() + CLOSE_TIMEOUT);
                    }
                    continue;
                }
                () = self.conn.close_requested.notified(), if close_deadline.is_none() => {
                    close_deadline = Some(tokio::time::Instant::now() + CLOSE_TIMEOUT);
                    continue;
                }
                changed = shutdown.changed(), if !shutting_down => {
                    shutting_down = changed.is_err() || *shutdown.borrow();
                    if shutting_down {
                        self.conn.close(1001, "going away".into());
                    }
                    continue;
                }
                () = async { tokio::time::sleep_until(deadline.unwrap_or_else(tokio::time::Instant::now)).await }, if deadline.is_some() => {
                    // O cliente não respondeu ao close.
                    ending.get_or_insert(Ending { code: 1006, reason: String::new() });
                    break;
                }
            };
            let message = match frame {
                None => break,
                Some(Ok(message)) => message,
                Some(Err(error)) => {
                    use tokio_tungstenite::tungstenite::Error;
                    let code = match &error {
                        Error::Capacity(_) => 1009,
                        Error::Protocol(_) | Error::Utf8(_) => 1002,
                        _ => 1006,
                    };
                    if code != 1006 {
                        self.conn.close(code, String::new());
                    }
                    ending.get_or_insert(Ending {
                        code,
                        reason: String::new(),
                    });
                    tracing::debug!(%error, "WebSocket: erro na conexão");
                    if code == 1006 {
                        break;
                    }
                    close_deadline.get_or_insert(tokio::time::Instant::now() + CLOSE_TIMEOUT);
                    continue;
                }
            };
            last_seen = Instant::now();
            let payload = match message {
                Message::Text(text) => {
                    let mut payload = self.base("message", &data);
                    payload["text"] = Value::String(text.as_str().to_owned());
                    payload
                }
                Message::Binary(bytes) => {
                    let mut payload = self.base("message", &data);
                    payload["binary"] =
                        Value::String(base64::engine::general_purpose::STANDARD.encode(&bytes));
                    payload
                }
                Message::Close(frame) => {
                    if ending.is_none() {
                        ending = Some(match frame {
                            Some(frame) => Ending {
                                code: frame.code.into(),
                                reason: frame.reason.as_str().to_owned(),
                            },
                            None => Ending {
                                code: 1005,
                                reason: String::new(),
                            },
                        });
                    }
                    // O tungstenite responde o close; o stream termina em seguida.
                    continue;
                }
                Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => continue,
            };
            if self.conn.closing.load(Ordering::Acquire) {
                // Fechando: mensagens que ainda chegam não vão ao JS.
                continue;
            }
            self.app
                .ws
                .stats
                .messages_in
                .fetch_add(1, Ordering::Relaxed);
            if let Some(quota) = self.options.message_rate_limit
                && !window.allow(quota)
            {
                self.conn.close(1008, "rate limit".into());
                continue;
            }
            if self.session_gone() {
                self.conn.close(1008, "session revoked".into());
                continue;
            }
            if let Err((code, reason)) = self.event(payload, &mut data).await {
                self.conn.close(code, reason.into());
            }
        }

        // Quem fechou primeiro: o servidor (o código que ele mandou) ou o
        // cliente (o do frame dele).
        let ending = ending.unwrap_or(Ending {
            code: 1006,
            reason: String::new(),
        });
        let mut close = self.base("close", &data);
        close["code"] = json!(ending.code);
        close["reason"] = Value::String(ending.reason);
        let mut ignored = Value::Null;
        let _ = self.event(close, &mut ignored).await;
        drop(stream);
        self.conn.closing.store(true, Ordering::Release);
        let _ = self.conn.tx.send(Outbound::Close(1000, String::new()));
        if tokio::time::timeout(Duration::from_secs(1), writer)
            .await
            .is_err()
        {
            tracing::debug!("WebSocket: escrita presa; conexão solta");
        }
    }
}

type Sink = futures::stream::SplitSink<WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>, Message>;

async fn write_loop(
    mut sink: Sink,
    mut outbound: mpsc::UnboundedReceiver<Outbound>,
    conn: Arc<Conn>,
) {
    // Junta o que já está na fila numa escrita só (fan-out de tópico manda
    // muitas mensagens de uma vez).
    'outer: while let Some(mut item) = outbound.recv().await {
        loop {
            match item {
                Outbound::Message(message, len) => {
                    let result = sink.feed(message).await;
                    conn.queued.fetch_sub(len, Ordering::AcqRel);
                    if result.is_err() {
                        break 'outer;
                    }
                }
                Outbound::Close(code, reason) => {
                    let frame = CloseFrame {
                        code: CloseCode::from(code),
                        reason: reason.into(),
                    };
                    let _ = sink.send(Message::Close(Some(frame))).await;
                    break 'outer;
                }
            }
            match outbound.try_recv() {
                Ok(next) => item = next,
                Err(_) => break,
            }
        }
        if sink.flush().await.is_err() {
            break;
        }
    }
    let _ = sink.flush().await;
}

#[cfg(test)]
impl Hub {
    /// Uma conexão sem socket (testes): o id e o que sai para ela.
    pub(crate) fn test_connection(
        self: &Arc<Self>,
        route: &str,
        ip: IpAddr,
        options: &WsOptions,
    ) -> (u64, mpsc::UnboundedReceiver<WsMessage>) {
        let (slot, _conn, mut outbound) = self.reserve(route, ip, options).unwrap();
        let id = slot.id;
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let _slot = slot;
            while let Some(item) = outbound.recv().await {
                if let Outbound::Message(message, _) = item {
                    let message = match message {
                        Message::Text(text) => WsMessage::Text(text.as_str().to_owned()),
                        Message::Binary(bytes) => WsMessage::Binary(bytes),
                        _ => continue,
                    };
                    if tx.send(message).is_err() {
                        break;
                    }
                }
            }
        });
        (id, rx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, HeaderValue::from_static(value));
        }
        map
    }

    #[test]
    fn detects_upgrade() {
        assert!(is_upgrade(&headers(&[
            ("upgrade", "websocket"),
            ("connection", "keep-alive, Upgrade")
        ])));
        assert!(!is_upgrade(&headers(&[("upgrade", "websocket")])));
        assert!(!is_upgrade(&headers(&[
            ("connection", "upgrade"),
            ("upgrade", "h2c")
        ])));
    }

    #[test]
    fn checks_origin() {
        let same = headers(&[("origin", "https://app.com"), ("host", "app.com")]);
        assert!(origin_allowed(&same, &[]));
        let cross = headers(&[("origin", "https://mal.com"), ("host", "app.com")]);
        assert!(!origin_allowed(&cross, &[]));
        assert!(origin_allowed(&cross, &["https://mal.com/".into()]));
        assert!(origin_allowed(&cross, &["*".into()]));
        // Cliente sem Origin (não é navegador): passa.
        assert!(origin_allowed(&headers(&[("host", "app.com")]), &[]));
        assert!(!origin_allowed(
            &headers(&[("origin", "null"), ("host", "app.com")]),
            &[]
        ));
    }

    #[test]
    fn chooses_protocol_in_server_order() {
        let requested = headers(&[("sec-websocket-protocol", "b, a")]);
        assert_eq!(
            choose_protocol(&requested, &["a".into(), "b".into()]),
            Some("a".into())
        );
        assert_eq!(choose_protocol(&requested, &["c".into()]), None);
    }

    #[test]
    fn options_have_safe_bounds() {
        let options: WsOptions = serde_json::from_value(json!({
            "maxPayload": 1, "idleTimeout": -3, "timeout": 1e9
        }))
        .unwrap();
        assert_eq!(options.max_payload(), 125);
        assert_eq!(options.idle(), Duration::from_secs(120));
        assert_eq!(options.event_timeout(), Duration::from_secs(300));
        assert_eq!(
            options.message_rate_limit,
            WsOptions::default().message_rate_limit
        );
    }

    #[test]
    fn window_limits_messages() {
        let mut window = Window {
            started: Instant::now(),
            count: 0,
        };
        let quota = Quota {
            max: 3,
            per_seconds: 60,
        };
        assert!((0..3).all(|_| window.allow(quota)));
        assert!(!window.allow(quota));
    }

    #[tokio::test]
    async fn hub_limits_topics_and_backpressure() {
        let hub = Hub::new();
        let ip: IpAddr = [10, 0, 0, 1].into();
        let options = WsOptions {
            max_connections_per_ip: 2,
            backpressure_limit: 2048,
            ..WsOptions::default()
        };
        let (a, _conn_a, mut rx_a) = hub.reserve("chat", ip, &options).unwrap();
        let (b, _conn_b, mut rx_b) = hub.reserve("chat", ip, &options).unwrap();
        assert_eq!(
            hub.reserve("chat", ip, &options).err(),
            Some(StatusCode::TOO_MANY_REQUESTS)
        );
        // Outro IP e outra rota têm a própria cota.
        let other = hub.reserve("chat", [10, 0, 0, 2].into(), &options).unwrap();
        drop(other);

        assert!(hub.subscribe(a.id, "sala"));
        assert!(hub.subscribe(b.id, "sala"));
        assert_eq!(hub.subscribers("sala"), 2);
        assert_eq!(
            hub.publish("sala", WsMessage::Text("oi".into()), Some(a.id)),
            1
        );
        assert!(
            matches!(rx_b.try_recv(), Ok(Outbound::Message(Message::Text(t), 2)) if t.as_str() == "oi")
        );
        assert!(rx_a.try_recv().is_err(), "quem publicou ficou de fora");

        // Fila de `a` estoura (ninguém lê): fecha com 1013 e recusa o resto.
        let big = WsMessage::Binary(bytes::Bytes::from(vec![0u8; 1500]));
        assert!(hub.send(a.id, big.clone()));
        assert!(!hub.send(a.id, big));
        assert_eq!(hub.stats.dropped_backpressure.load(Ordering::Relaxed), 1);
        let _ = rx_a.try_recv();
        assert!(matches!(rx_a.try_recv(), Ok(Outbound::Close(1013, _))));

        // Ao cair, a conexão sai dos tópicos e libera a vaga.
        drop(a);
        assert_eq!(hub.subscribers("sala"), 1);
        let again = hub.reserve("chat", ip, &options).unwrap();
        assert_eq!(hub.open_connections(), 2);

        hub.shutdown();
        assert!(matches!(rx_b.try_recv(), Ok(Outbound::Close(1001, _))));
        assert_eq!(
            hub.reserve("chat", [10, 0, 0, 3].into(), &options).err(),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        drop((b, again));
        hub.drain(Duration::from_millis(10)).await;
        assert_eq!(hub.open_connections(), 0);
        assert_eq!(hub.subscribers("sala"), 0);
    }
}
