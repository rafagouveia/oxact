//! Span da requisição HTTP (OpenTelemetry) e log de acesso em JSON.
//!
//! Desligados (o padrão), nada aqui roda: `Http::respond` confere [`active`]
//! (uma leitura atômica e um booleano) e segue o caminho de sempre. Ligados,
//! a requisição ganha um span `server` com os atributos semânticos padrão
//! (`http.*`, `url.*`, `client.address`), ligado ao `traceparent` de quem
//! chamou, e o corpo da resposta é envolvido para fechar o span e escrever o
//! log só quando o último byte sair (o SSR em streaming inclusive).

use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::mpsc;
use std::task::{Context, Poll};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, header};
use axum::response::Response;
use bytes::Bytes;
use http_body::{Body as HttpBody, Frame, SizeHint};
use oxact_telemetry::TARGET;
use tracing::Span;
use tracing::field::Empty;

use crate::App;

/// Algo a observar nesta requisição?
#[inline]
pub(crate) fn active(app: &App) -> bool {
    oxact_telemetry::enabled() || app.options.access_log || crate::devtools::enabled()
}

/// Span filho do atual (`proxy`, `route handler`, `action`...). Sem
/// telemetria, `Span::none()`.
pub(crate) fn span(kind: &'static str, detail: &str) -> Span {
    if !oxact_telemetry::enabled() {
        return Span::none();
    }
    tracing::info_span!(
        target: TARGET,
        "op",
        otel.name = %format!("{kind} {detail}"),
        oxact.kind = kind,
        oxact.target = detail,
        oxact.outcome = Empty,
        otel.status_code = Empty,
        otel.status_description = Empty,
    )
}

/// Span raiz de algo que não nasce de uma requisição HTTP: eventos de
/// WebSocket, execução de cron, handoff. Sem telemetria, `Span::none()`.
pub(crate) fn root(kind: &'static str, detail: &str) -> Span {
    if !oxact_telemetry::enabled() {
        return Span::none();
    }
    tracing::info_span!(
        target: TARGET,
        parent: None,
        "op",
        otel.name = %format!("{kind} {detail}"),
        otel.kind = "internal",
        oxact.kind = kind,
        oxact.target = detail,
        oxact.outcome = Empty,
        otel.status_code = Empty,
        otel.status_description = Empty,
    )
}

/// Marca o fim de um span de [`root`] ou [`span`]: o resultado e, num
/// erro, o status.
pub(crate) fn outcome(span: &Span, outcome: &str, error: Option<&str>) {
    span.record("oxact.outcome", outcome);
    if let Some(error) = error {
        span.record("otel.status_code", "ERROR");
        span.record("otel.status_description", error);
    }
}

/// Uma etapa do portão de segurança das actions (CSRF, policy, rate limit,
/// schema), como span filho da action, com o resultado.
pub(crate) fn gate<T, E>(name: &'static str, check: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    if !oxact_telemetry::enabled() {
        return check();
    }
    let span = tracing::info_span!(
        target: TARGET,
        "gate",
        otel.name = %format!("security.{name}"),
        oxact.gate = name,
        oxact.gate.outcome = Empty,
        otel.status_code = Empty,
    );
    let result = span.in_scope(check);
    let outcome = if result.is_ok() { "pass" } else { "deny" };
    span.record("oxact.gate.outcome", outcome);
    if result.is_err() {
        span.record("otel.status_code", "ERROR");
    }
    result
}

/// O padrão da rota no span da requisição (`http.route`), quando a borda o
/// descobre depois (ex.: depois de um rewrite). O nome do span não muda: o
/// `tracing-opentelemetry` só o aceita antes de o span ser construído, e o
/// nome com a rota sai em [`Observed::start`].
pub(crate) fn record_route(_method: &Method, route: &str) {
    if !oxact_telemetry::enabled() {
        return;
    }
    Span::current().record("http.route", route);
}

/// A decisão do i18n no span da requisição: `pass`, `redirect` ou
/// `rewrite`, de onde veio o locale (`cookie`, `accept-language`, `domain`,
/// `path`, `default`, `plain`), o destino e o locale que a rota vai ver.
pub(crate) fn record_i18n(
    outcome: &'static str,
    source: &'static str,
    location: Option<&str>,
    locale: Option<&str>,
) {
    if !oxact_telemetry::enabled() {
        return;
    }
    let span = Span::current();
    span.record("oxact.i18n.outcome", outcome);
    span.record("oxact.i18n.source", source);
    if let Some(location) = location {
        span.record("oxact.i18n.location", location);
    }
    if let Some(locale) = locale {
        span.record("oxact.locale", locale);
    }
}

/// O locale que a rota vê (o do prefixo, ou o padrão fora de `[lang]`).
pub(crate) fn record_i18n_locale(locale: &str) {
    if oxact_telemetry::enabled() {
        Span::current().record("oxact.locale", locale);
    }
}

/// A requisição está em draft mode (preview): fora de todo cache.
pub(crate) fn record_draft() {
    if oxact_telemetry::enabled() {
        Span::current().record("oxact.draft", true);
    }
}

/// Tempo do início da renderização até o primeiro pedaço de HTML.
pub(crate) fn first_byte(started: Option<Instant>) {
    if let Some(started) = started {
        Span::current().record(
            "oxact.ssr.first_byte_ms",
            started.elapsed().as_secs_f64() * 1000.0,
        );
    }
}

/// Começo da medida do primeiro byte (só com a telemetria ligada).
#[inline]
pub(crate) fn start_clock() -> Option<Instant> {
    oxact_telemetry::enabled().then(Instant::now)
}

fn text(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Uma requisição observada, do primeiro header ao último byte.
pub(crate) struct Observed {
    pub(crate) span: Span,
    start: Instant,
    method: Method,
    path: String,
    query: Option<String>,
    ip: IpAddr,
    user_agent: Option<String>,
    access_log: bool,
}

impl Observed {
    pub(crate) fn start(app: &App, request: &Request<Body>, peer: SocketAddr) -> Self {
        let headers = request.headers();
        // O IP real do cliente atrás de proxies confiáveis (o mesmo do rate limit).
        let ip = app.client_ip(peer.ip(), headers);
        let method = request.method().clone();
        let path = request.uri().path().to_owned();
        let query = request.uri().query().map(str::to_owned);
        let user_agent = text(headers, header::USER_AGENT).map(str::to_owned);
        let span = if oxact_telemetry::enabled() {
            // O nome só vale na criação do span: a rota sai aqui. No Flight
            // (`/_oxact/rsc/x`), a rota da página com o prefixo.
            let route = match path.strip_prefix(crate::FLIGHT_PREFIX) {
                Some(rest) if rest.is_empty() || rest.starts_with('/') => app
                    .edge
                    .route_of(if rest.is_empty() { "/" } else { rest })
                    .map(|route| format!("{}{route}", crate::FLIGHT_PREFIX)),
                _ => app.edge.route_of_request(&path, headers),
            };
            let name = match &route {
                Some(route) => format!("{method} {route}"),
                None => method.to_string(),
            };
            let span = tracing::info_span!(
                target: TARGET,
                parent: None,
                "request",
                otel.name = %name,
                otel.kind = "server",
                http.request.method = %method,
                http.route = route.as_deref(),
                http.response.status_code = Empty,
                url.path = %path,
                url.query = query.as_deref(),
                url.scheme = "http",
                server.address = text(headers, header::HOST),
                client.address = %ip,
                network.peer.address = %peer.ip(),
                network.protocol.version = "1.1",
                user_agent.original = user_agent.as_deref(),
                http.response.body.size = Empty,
                oxact.cache = Empty,
                oxact.ssr.first_byte_ms = Empty,
                oxact.locale = Empty,
                oxact.draft = Empty,
                oxact.i18n.outcome = Empty,
                oxact.i18n.source = Empty,
                oxact.i18n.location = Empty,
                otel.status_code = Empty,
                otel.status_description = Empty,
            );
            let traceparent = headers.get("traceparent").and_then(|v| v.to_str().ok());
            oxact_telemetry::set_remote_parent(&span, traceparent);
            span
        } else {
            Span::none()
        };
        Self {
            span,
            start: Instant::now(),
            method,
            path,
            query,
            ip,
            user_agent,
            access_log: app.options.access_log,
        }
    }

    /// Registra o status e entrega a resposta com o corpo envolvido: o span
    /// fecha e o log sai quando o corpo terminar (ou o cliente desistir).
    pub(crate) fn finish(self, response: Response) -> Response {
        let status = response.status().as_u16();
        let cache = response
            .headers()
            .get("x-oxact-cache")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        self.span.record("http.response.status_code", status);
        if let Some(cache) = &cache {
            self.span.record("oxact.cache", cache.as_str());
        }
        if status >= 500 {
            self.span.record("otel.status_code", "ERROR");
        }
        // `oxact dev`: o tempo até os headers, para o MCP.
        if crate::devtools::enabled() {
            crate::devtools::record(
                self.method.as_str(),
                &self.path,
                status,
                self.start.elapsed(),
                cache.as_deref(),
            );
        }
        let (parts, body) = response.into_parts();
        let finish = Finish {
            observed: Some(self),
            status,
            cache,
            bytes: 0,
        };
        Response::from_parts(
            parts,
            Body::new(ObservedBody {
                inner: body,
                finish,
            }),
        )
    }
}

struct Finish {
    observed: Option<Observed>,
    status: u16,
    cache: Option<String>,
    bytes: u64,
}

impl Drop for Finish {
    fn drop(&mut self) {
        let Some(observed) = self.observed.take() else {
            return;
        };
        observed.span.record("http.response.body.size", self.bytes);
        if observed.access_log {
            access_log(access_line(
                &observed,
                self.status,
                self.bytes,
                self.cache.as_deref(),
            ));
        }
        // O span fecha aqui (último clone), com o fim do corpo.
        drop(observed);
    }
}

/// Corpo da resposta que conta os bytes e fecha a observação no fim.
struct ObservedBody {
    inner: Body,
    finish: Finish,
}

impl HttpBody for ObservedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = &mut *self;
        let poll = Pin::new(&mut this.inner).poll_frame(cx);
        match &poll {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(data) = frame.data_ref() {
                    this.finish.bytes += data.len() as u64;
                }
            }
            Poll::Ready(Some(Err(_))) => {
                if let Some(observed) = &this.finish.observed {
                    oxact_telemetry::record_error(&observed.span, "corpo interrompido");
                }
            }
            _ => {}
        }
        poll
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

// ---------------------------------------------------------------------------
// Log de acesso
// ---------------------------------------------------------------------------

/// A linha JSON de uma requisição, montada à mão (sem `serde_json::Value`).
fn access_line(observed: &Observed, status: u16, bytes: u64, cache: Option<&str>) -> String {
    use std::fmt::Write;
    let ms = observed.start.elapsed().as_secs_f64() * 1000.0;
    let mut line = String::with_capacity(256);
    let _ = write!(line, "{{\"ts\":\"{}\",\"method\":", timestamp());
    push_json(&mut line, Some(observed.method.as_str()));
    line.push_str(",\"path\":");
    push_json(&mut line, Some(&observed.path));
    line.push_str(",\"query\":");
    push_json(&mut line, observed.query.as_deref());
    let _ = write!(
        line,
        ",\"status\":{status},\"ms\":{ms:.3},\"bytes\":{bytes},\"ip\":\"{}\",\"ua\":",
        observed.ip
    );
    push_json(&mut line, observed.user_agent.as_deref());
    line.push_str(",\"cache\":");
    push_json(&mut line, cache);
    line.push_str(",\"trace_id\":");
    push_json(
        &mut line,
        oxact_telemetry::trace_id(&observed.span).as_deref(),
    );
    line.push('}');
    line
}

/// Texto JSON (com escape) ou `null`.
fn push_json(out: &mut String, value: Option<&str>) {
    use std::fmt::Write;
    let Some(value) = value else {
        out.push_str("null");
        return;
    };
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Uma linha JSON por requisição na saída padrão. A requisição só entrega a
/// linha a um canal; uma thread à parte grava em lote a cada 25 ms. Acordar
/// a thread a cada linha (futex) e gravar uma por vez custava ~30 µs por
/// requisição na página leve.
fn access_log(line: String) {
    let _ = writer().send(Log::Line(line));
}

enum Log {
    Line(String),
    /// Grava o que estiver na fila e avisa.
    Flush(mpsc::SyncSender<()>),
}

fn writer() -> &'static mpsc::Sender<Log> {
    static WRITER: std::sync::OnceLock<mpsc::Sender<Log>> = std::sync::OnceLock::new();
    WRITER.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Log>();
        let _ = std::thread::Builder::new()
            .name("oxact-access-log".into())
            .spawn(move || {
                use std::io::Write;
                let stdout = std::io::stdout();
                let mut out = std::io::BufWriter::with_capacity(64 * 1024, stdout.lock());
                loop {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    loop {
                        match rx.try_recv() {
                            Ok(Log::Line(line)) => {
                                let _ = out.write_all(line.as_bytes());
                                let _ = out.write_all(b"\n");
                            }
                            Ok(Log::Flush(done)) => {
                                let _ = out.flush();
                                let _ = done.send(());
                            }
                            Err(mpsc::TryRecvError::Empty) => break,
                            Err(mpsc::TryRecvError::Disconnected) => {
                                let _ = out.flush();
                                return;
                            }
                        }
                    }
                    let _ = out.flush();
                }
            });
        tx
    })
}

/// No encerramento: grava as linhas que ainda estão na fila (até 1 s).
pub(crate) fn flush_access_log() {
    let (done, wait) = mpsc::sync_channel(1);
    if writer().send(Log::Flush(done)).is_ok() {
        let _ = wait.recv_timeout(std::time::Duration::from_secs(1));
    }
}

/// Agora em RFC 3339 (UTC, milissegundos).
fn timestamp() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format_utc(now.as_secs(), now.subsec_millis())
}

fn format_utc(secs: u64, millis: u32) -> String {
    let days = i64::try_from(secs / 86_400).unwrap_or(0);
    let rest = secs % 86_400;
    // Dias desde 1970 → data civil (Howard Hinnant, `civil_from_days`).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_escaping() {
        let mut out = String::new();
        push_json(&mut out, Some("a\"b\\c\nd\u{1}é"));
        assert_eq!(out, r#""a\"b\\c\nd\u0001é""#);
        let mut none = String::new();
        push_json(&mut none, None);
        assert_eq!(none, "null");
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed, "a\"b\\c\nd\u{1}é");
    }

    #[test]
    fn utc_dates() {
        assert_eq!(format_utc(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_utc(1_795_000_000, 7), "2026-11-18T11:06:40.007Z");
        assert_eq!(format_utc(951_782_400, 0), "2000-02-29T00:00:00.000Z");
    }
}
