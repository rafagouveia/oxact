//! Telemetria do `oxact dev`, lida pelo MCP (`mcp.rs`): os últimos logs
//! do servidor (Rust e `console` do V8) e do navegador, os erros com stack e
//! o tempo de cada rota. Só liga em dev ([`enable`]); em produção cada
//! requisição paga uma leitura atômica e nada é guardado.

use std::collections::{HashMap, VecDeque};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::Context;

const MAX_LOGS: usize = 500;
const MAX_ERRORS: usize = 100;
const MAX_ROUTES: usize = 1000;
/// Alvo dos logs do `console` do V8 (o terminal já os mostra; só o MCP guarda).
pub const CONSOLE_TARGET: &str = "oxact::console";

static ENABLED: AtomicBool = AtomicBool::new(false);
static STATE: LazyLock<State> = LazyLock::new(State::default);

#[derive(Default)]
struct State {
    logs: Mutex<VecDeque<LogEntry>>,
    errors: Mutex<VecDeque<ErrorEntry>>,
    routes: Mutex<HashMap<String, RouteStat>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Liga a coleta (só o `oxact dev` chama).
pub fn enable() {
    ENABLED.store(true, Ordering::Relaxed);
}

pub(crate) fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct LogEntry {
    /// Milissegundos desde a época Unix.
    pub at: u64,
    /// `server` (Rust), `console` (V8) ou `browser`.
    pub source: &'static str,
    pub level: String,
    pub target: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ErrorEntry {
    pub at: u64,
    pub source: &'static str,
    pub message: String,
    /// Stack como o V8 a mostrou (o MCP a passa pelos source maps do Vite).
    pub stack: Option<String>,
    /// URL da página (erros do navegador).
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub(crate) struct RouteStat {
    pub count: u64,
    pub total_ms: f64,
    pub max_ms: f64,
    pub last_ms: f64,
    pub last_status: u16,
    /// `HIT`, `STALE`, `MISS` ou nada (sem ISR).
    pub last_cache: Option<String>,
    pub last_at: u64,
    pub method: String,
}

fn push<T>(list: &Mutex<VecDeque<T>>, item: T, max: usize) {
    let mut list = lock(list);
    if list.len() >= max {
        list.pop_front();
    }
    list.push_back(item);
}

/// Separa a primeira linha (a mensagem) do resto (a stack do V8).
fn split_stack(text: &str) -> (String, Option<String>) {
    match text.find("\n    at ") {
        Some(index) => (text[..index].to_owned(), Some(text[index + 1..].to_owned())),
        None => (text.to_owned(), None),
    }
}

pub(crate) fn log(source: &'static str, level: &str, target: &str, message: String) {
    if !enabled() {
        return;
    }
    if level == "error" {
        let (first, stack) = split_stack(&message);
        push(
            &STATE.errors,
            ErrorEntry {
                at: now_ms(),
                source,
                message: first,
                stack,
                url: None,
            },
            MAX_ERRORS,
        );
    }
    push(
        &STATE.logs,
        LogEntry {
            at: now_ms(),
            source,
            level: level.to_owned(),
            target: target.to_owned(),
            message,
        },
        MAX_LOGS,
    );
}

/// Erro ou log vindo do navegador (`POST /_oxact/dev/log`).
pub(crate) fn browser(level: &str, message: String, stack: Option<String>, url: Option<String>) {
    if !enabled() {
        return;
    }
    if level == "error" {
        push(
            &STATE.errors,
            ErrorEntry {
                at: now_ms(),
                source: "browser",
                message: message.clone(),
                stack: stack.clone(),
                url: url.clone(),
            },
            MAX_ERRORS,
        );
    }
    let mut text = message;
    if let Some(stack) = stack {
        text.push('\n');
        text.push_str(&stack);
    }
    if let Some(url) = url {
        let _ = write!(text, " ({url})");
    }
    push(
        &STATE.logs,
        LogEntry {
            at: now_ms(),
            source: "browser",
            level: level.to_owned(),
            target: "browser".into(),
            message: text,
        },
        MAX_LOGS,
    );
}

/// Uma resposta: método, caminho, status, tempo até os headers e o ISR.
pub(crate) fn record(
    method: &str,
    path: &str,
    status: u16,
    elapsed: Duration,
    cache: Option<&str>,
) {
    if !enabled() {
        return;
    }
    let ms = elapsed.as_secs_f64() * 1000.0;
    let mut routes = lock(&STATE.routes);
    if routes.len() >= MAX_ROUTES && !routes.contains_key(path) {
        return;
    }
    let stat = routes.entry(path.to_owned()).or_default();
    stat.count += 1;
    stat.total_ms += ms;
    stat.max_ms = stat.max_ms.max(ms);
    stat.last_ms = ms;
    stat.last_status = status;
    stat.last_cache = cache.map(str::to_owned);
    stat.last_at = now_ms();
    method.clone_into(&mut stat.method);
}

pub(crate) fn logs() -> Vec<LogEntry> {
    lock(&STATE.logs).iter().cloned().collect()
}

pub(crate) fn errors() -> Vec<ErrorEntry> {
    lock(&STATE.errors).iter().cloned().collect()
}

pub(crate) fn routes() -> Vec<(String, RouteStat)> {
    lock(&STATE.routes)
        .iter()
        .map(|(path, stat)| (path.clone(), stat.clone()))
        .collect()
}

/// Camada do `tracing` que guarda os eventos (só com a coleta ligada).
pub struct DevLayer;

/// A camada para o `tracing_subscriber` da CLI.
pub fn layer() -> DevLayer {
    DevLayer
}

#[derive(Default)]
struct Fields {
    message: String,
    rest: String,
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            value.clone_into(&mut self.message);
        } else {
            let _ = write!(self.rest, " {}={value}", field.name());
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            let _ = write!(self.message, "{value:?}");
        } else {
            let _ = write!(self.rest, " {}={value:?}", field.name());
        }
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for DevLayer {
    fn on_event(&self, event: &tracing::Event<'_>, _ctx: Context<'_, S>) {
        if !enabled() {
            return;
        }
        let meta = event.metadata();
        let mut fields = Fields::default();
        event.record(&mut fields);
        let level = meta.level().as_str().to_ascii_lowercase();
        let (source, target) = if meta.target() == CONSOLE_TARGET {
            ("console", "console")
        } else {
            ("server", meta.target())
        };
        log(
            source,
            &level,
            target,
            format!("{}{}", fields.message, fields.rest),
        );
    }
}

/// O filtro da camada do MCP, com interesse estático: os eventos do
/// oxact até INFO; o resto, só avisos e erros. Um `filter_fn` com
/// [`interesting`] faria todo `debug!` desligado das dependências ser
/// avaliado em cada chamada, inclusive em produção.
pub fn filter() -> tracing_subscriber::filter::Targets {
    use tracing_subscriber::filter::LevelFilter;
    tracing_subscriber::filter::Targets::new()
        .with_default(LevelFilter::WARN)
        .with_target("oxact", LevelFilter::INFO)
}

/// Os eventos que interessam ao MCP: os do oxact até INFO; o resto, só
/// avisos e erros (para não ligar o TRACE das dependências).
pub fn interesting(meta: &tracing::Metadata<'_>) -> bool {
    let level = *meta.level();
    if meta.target().starts_with("oxact") {
        level <= tracing::Level::INFO
    } else {
        level <= tracing::Level::WARN
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stack_is_split_from_the_message() {
        let (message, stack) = split_stack("Error: x\n    at Page (/app/page.tsx:3:9)");
        assert_eq!(message, "Error: x");
        assert_eq!(stack.as_deref(), Some("    at Page (/app/page.tsx:3:9)"));
        assert_eq!(split_stack("só texto").1, None);
    }
}
