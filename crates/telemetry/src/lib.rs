//! Observabilidade do oxact: logs (`tracing`) e traces OpenTelemetry
//! exportados por OTLP/HTTP (protobuf).
//!
//! Os spans nascem no Rust (requisição, render, action, banco, cache, `fetch`),
//! sem `AsyncLocalStorage` no JS. Desligado, nada é criado: todo ponto que
//! criaria um span confere [`enabled`] antes (uma leitura atômica) e usa
//! `Span::none()`. Ligado, o subscriber global ganha a camada do
//! `tracing-opentelemetry`, que só enxerga os spans do alvo [`TARGET`] e os
//! eventos de aviso e erro.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use opentelemetry::trace::{SpanContext, TraceContextExt, TracerProvider as _};
use opentelemetry::{Context, KeyValue};
use opentelemetry_otlp::{Protocol, WithExportConfig, WithHttpConfig};
use opentelemetry_sdk::Resource;
use opentelemetry_sdk::trace::{Sampler, SdkTracerProvider};
use serde::Deserialize;
use tracing::Span;
use tracing_opentelemetry::OpenTelemetrySpanExt;
use tracing_subscriber::filter::{EnvFilter, LevelFilter, Targets};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{Layer, Registry};

/// Alvo dos spans exportados. A camada de logs no terminal os ignora.
pub const TARGET: &str = "oxact::otel";

static ENABLED: AtomicBool = AtomicBool::new(false);

/// Traces ligados? Uma leitura atômica: é o que o caminho quente paga
/// quando a telemetria está desligada.
#[inline]
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// Seção `telemetry` do `oxact.config.ts`. As variáveis `OTEL_*` vencem.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// `false` desliga mesmo com endpoint.
    pub enabled: Option<bool>,
    /// Base do coletor OTLP/HTTP (`http://otel:4318`); `/v1/traces` é
    /// acrescentado se o caminho estiver vazio.
    pub endpoint: Option<String>,
    pub service_name: Option<String>,
    /// Headers do exportador (ex.: chave de API do fornecedor).
    #[serde(default)]
    pub headers: HashMap<String, String>,
    /// Fração das requisições sem `traceparent` que geram trace (0 a 1).
    /// Com `traceparent`, vale a decisão de quem chamou.
    pub sample_rate: Option<f64>,
}

impl Settings {
    /// Lê a seção `telemetry` do JSON da config (`dist/server/oxact.json`).
    pub fn from_config_json(text: &str) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_str(text).ok()?;
        serde_json::from_value(value.get("telemetry")?.clone()).ok()
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

/// Quando os traces ficam ligados: `OTEL_SDK_DISABLED=true` desliga; um
/// endpoint nas variáveis `OTEL_EXPORTER_OTLP_*` liga; senão, a config.
fn active(settings: &Settings) -> bool {
    if env("OTEL_SDK_DISABLED").is_some_and(|v| v.eq_ignore_ascii_case("true")) {
        return false;
    }
    if env("OTEL_EXPORTER_OTLP_ENDPOINT").is_some()
        || env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").is_some()
    {
        return true;
    }
    settings.enabled != Some(false) && settings.endpoint.is_some()
}

/// Mantém o exportador vivo. Ao ser descartado, envia o que falta.
#[derive(Default)]
pub struct Guard {
    provider: Option<SdkTracerProvider>,
}

impl Guard {
    /// Envia agora os spans em espera (testes, encerramento).
    pub fn flush(&self) {
        if let Some(provider) = &self.provider {
            let _ = provider.force_flush();
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.provider.is_some()
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(provider) = self.provider.take() {
            let _ = provider.shutdown_with_timeout(Duration::from_secs(5));
            ENABLED.store(false, Ordering::Relaxed);
        }
    }
}

/// Instala o subscriber global (uma vez, no início): logs no terminal
/// (`RUST_LOG`, padrão `info`), a exportação OTLP se configurada e as
/// camadas de `extra` (ex.: a do MCP do `oxact dev`).
///
/// Todo filtro precisa ter interesse estático (`EnvFilter`, `Targets`): um
/// `debug!` desligado no caminho quente (hyper, tokio) continua custando
/// zero. Um `filter_fn` dá interesse "às vezes" a todo callsite e obriga cada
/// um a ser avaliado em toda chamada (medido: ~12% a menos de req/s na
/// página leve, com a telemetria desligada).
pub fn init(settings: &Settings, extra: Vec<Boxed>) -> Guard {
    let (layer, guard) = match otel_layer(settings) {
        Ok(Some((layer, provider))) => (
            Some(layer),
            Guard {
                provider: Some(provider),
            },
        ),
        Ok(None) => (None, Guard::default()),
        Err(error) => {
            eprintln!("OpenTelemetry desligado: {error}");
            (None, Guard::default())
        }
    };
    let on = layer.is_some();
    let mut layers: Vec<Boxed> = layer.into_iter().collect();
    layers.push(fmt_layer());
    layers.extend(extra);
    Registry::default().with(layers).try_init().ok();
    if on {
        ENABLED.store(true, Ordering::Relaxed);
        tracing::info!("OpenTelemetry ligado (OTLP/HTTP)");
    }
    guard
}

/// Uma camada do subscriber global (filtrada por dentro).
pub type Boxed = Box<dyn Layer<Registry> + Send + Sync>;

/// Alvo do `console` do V8 copiado para o `tracing` em dev: o terminal já
/// mostrou a linha; só o MCP guarda.
const CONSOLE_TARGET: &str = "oxact::console";

/// Logs no terminal (`RUST_LOG`). Os spans exportados ficam de fora (senão
/// cada linha de log de uma requisição ganharia o prefixo do span), e o
/// `console` do V8 também (já saiu no terminal).
fn fmt_layer() -> Boxed {
    let mut filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    for target in [TARGET, CONSOLE_TARGET] {
        if let Ok(directive) = format!("{target}=off").parse() {
            filter = filter.add_directive(directive);
        }
    }
    tracing_subscriber::fmt::layer().with_filter(filter).boxed()
}

/// A camada do `tracing-opentelemetry` e o provider.
fn otel_layer(settings: &Settings) -> Result<Option<(Boxed, SdkTracerProvider)>, String> {
    if !active(settings) {
        return Ok(None);
    }
    let provider = provider(settings)?;
    let tracer = provider.tracer("oxact");
    // Os spans do oxact e, de resto, só avisos e erros (viram eventos
    // do span em que acontecerem).
    let only_ours = Targets::new()
        .with_default(LevelFilter::WARN)
        .with_target(TARGET, LevelFilter::INFO);
    let layer = tracing_opentelemetry::layer()
        .with_tracer(tracer)
        .with_location(false)
        .with_threads(false)
        .with_target(false)
        .with_level(false)
        .with_tracked_inactivity(false)
        .with_filter(only_ours)
        .boxed();
    Ok(Some((layer, provider)))
}

/// `http://coletor:4318` vira `http://coletor:4318/v1/traces`; um caminho
/// próprio fica como está.
fn traces_url(endpoint: &str) -> String {
    let trimmed = endpoint.trim_end_matches('/');
    let path_start = trimmed.find("://").map_or(0, |i| i + 3);
    if trimmed[path_start..].contains('/') {
        trimmed.to_owned()
    } else {
        format!("{trimmed}/v1/traces")
    }
}

fn provider(settings: &Settings) -> Result<SdkTracerProvider, String> {
    let mut builder = opentelemetry_otlp::SpanExporter::builder()
        .with_http()
        .with_protocol(Protocol::HttpBinary)
        .with_timeout(Duration::from_secs(5));
    // As variáveis de ambiente vencem a config (o exportador as lê sozinho).
    let from_env = env("OTEL_EXPORTER_OTLP_ENDPOINT").is_some()
        || env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").is_some();
    if !from_env && let Some(endpoint) = &settings.endpoint {
        builder = builder.with_endpoint(traces_url(endpoint));
    }
    if !settings.headers.is_empty() {
        builder = builder.with_headers(settings.headers.clone());
    }
    let exporter = builder.build().map_err(|e| e.to_string())?;
    let service = env("OTEL_SERVICE_NAME")
        .or_else(|| settings.service_name.clone())
        .unwrap_or_else(|| "oxact".to_owned());
    let ratio = env("OTEL_TRACES_SAMPLER_ARG")
        .and_then(|v| v.parse::<f64>().ok())
        .or(settings.sample_rate)
        .unwrap_or(1.0)
        .clamp(0.0, 1.0);
    let resource = Resource::builder()
        .with_service_name(service)
        .with_attribute(KeyValue::new("telemetry.sdk.name", "oxact"))
        .build();
    Ok(SdkTracerProvider::builder()
        .with_batch_exporter(exporter)
        .with_sampler(Sampler::ParentBased(Box::new(Sampler::TraceIdRatioBased(
            ratio,
        ))))
        .with_resource(resource)
        .build())
}

// ---------------------------------------------------------------------------
// Propagação W3C (`traceparent`)
// ---------------------------------------------------------------------------

/// Lê `traceparent` (W3C Trace Context): `00-<trace>-<span>-<flags>`.
pub fn parse_traceparent(value: &str) -> Option<SpanContext> {
    use opentelemetry::trace::{SpanId, TraceFlags, TraceId, TraceState};
    let mut parts = value.trim().split('-');
    let version = parts.next()?;
    let trace = parts.next()?;
    let span = parts.next()?;
    let flags = parts.next()?;
    if version.len() != 2 || version == "ff" || trace.len() != 32 || span.len() != 16 {
        return None;
    }
    if version == "00" && parts.next().is_some() {
        return None;
    }
    let trace = TraceId::from_hex(trace).ok()?;
    let span = SpanId::from_hex(span).ok()?;
    let flags = u8::from_str_radix(flags.get(..2)?, 16).ok()?;
    if trace == TraceId::INVALID || span == SpanId::INVALID {
        return None;
    }
    Some(SpanContext::new(
        trace,
        span,
        TraceFlags::new(flags) & TraceFlags::SAMPLED,
        true,
        TraceState::default(),
    ))
}

/// Liga o span a um trace que veio de fora (o `traceparent` da requisição).
pub fn set_remote_parent(span: &Span, traceparent: Option<&str>) {
    if let Some(context) = traceparent.and_then(parse_traceparent) {
        let _ = span.set_parent(Context::new().with_remote_span_context(context));
    }
}

/// O contexto OpenTelemetry de um span, para ser pai de outro sem segurar o
/// primeiro aberto (um span só termina quando o último `Span` cai).
#[derive(Clone, Debug)]
pub struct Parent(Context);

pub fn parent_of(span: &Span) -> Parent {
    Parent(span.context())
}

/// Faz `span` (recém-criado, com `parent: None`) filho de `parent`.
pub fn adopt(span: &Span, parent: &Parent) {
    let _ = span.set_parent(parent.0.clone());
}

/// O `traceparent` que identifica `span` (para o `fetch` de saída).
pub fn traceparent(span: &Span) -> Option<String> {
    let context = span.context();
    let span_context = context.span().span_context().clone();
    span_context.is_valid().then(|| {
        format!(
            "00-{}-{}-{:02x}",
            span_context.trace_id(),
            span_context.span_id(),
            span_context.trace_flags().to_u8()
        )
    })
}

/// O id do trace de `span`, para correlacionar o log de acesso.
pub fn trace_id(span: &Span) -> Option<String> {
    let context = span.context();
    let span_context = context.span().span_context().clone();
    span_context
        .is_valid()
        .then(|| span_context.trace_id().to_string())
}

/// Marca o span como erro (status do OpenTelemetry). Precisa dos campos
/// `otel.status_code` e `otel.status_description` declarados como `Empty`.
pub fn record_error(span: &Span, message: &str) {
    span.record("otel.status_code", "ERROR");
    span.record("otel.status_description", message);
}

/// Primeira palavra de uma consulta SQL, em maiúsculas (`db.operation.name`).
pub fn sql_operation(sql: &str) -> &'static str {
    let word = sql
        .trim_start()
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or("");
    const KNOWN: &[&str] = &[
        "SELECT", "INSERT", "UPDATE", "DELETE", "WITH", "BEGIN", "COMMIT", "ROLLBACK", "CREATE",
        "DROP", "ALTER", "PRAGMA", "REPLACE", "UPSERT", "MERGE", "EXPLAIN",
    ];
    KNOWN
        .iter()
        .find(|known| known.eq_ignore_ascii_case(word))
        .copied()
        .unwrap_or("QUERY")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traceparent_parse() {
        let ctx =
            parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01").unwrap();
        assert_eq!(
            ctx.trace_id().to_string(),
            "4bf92f3577b34da6a3ce929d0e0e4736"
        );
        assert!(ctx.is_sampled() && ctx.is_remote());
        assert!(
            parse_traceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01").is_none()
        );
        assert!(parse_traceparent("lixo").is_none());
        assert!(
            parse_traceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01").is_none()
        );
        // Versão futura: campos a mais são aceitos.
        assert!(
            parse_traceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00-x")
                .is_some()
        );
    }

    #[test]
    fn urls_and_sql() {
        assert_eq!(traces_url("http://c:4318"), "http://c:4318/v1/traces");
        assert_eq!(traces_url("http://c:4318/"), "http://c:4318/v1/traces");
        assert_eq!(
            traces_url("https://x.io/otlp/v1/traces"),
            "https://x.io/otlp/v1/traces"
        );
        assert_eq!(sql_operation("  select * from t"), "SELECT");
        assert_eq!(sql_operation("with x as (select 1) select"), "WITH");
        assert_eq!(sql_operation("vacuum"), "QUERY");
    }
}
