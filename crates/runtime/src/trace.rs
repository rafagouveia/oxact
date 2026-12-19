//! Spans do que o JS faz dentro de uma requisição: banco, cache e `fetch`.
//!
//! Sem `AsyncLocalStorage`: o bootstrap guarda o id da requisição no
//! contexto assíncrono nativo do V8 (o mesmo que segue os `await`), e cada
//! wrapper passa esse id às ops abaixo. O span nasce e termina aqui, filho
//! do span da renderização (`Render::span`). Desligado, o JS nem chama estas
//! ops (`op_rr_trace_enabled`).

use std::collections::HashMap;

use deno_core::{OpState, op2};
use oxact_telemetry::{TARGET, record_error};
use tracing::Span;
use tracing::field::Empty;

use crate::ops::Inflight;

/// Tipos de span (o mesmo número no bootstrap.js).
const KIND_DB: u32 = 1;
const KIND_CACHE: u32 = 2;
const KIND_FETCH: u32 = 3;

/// Acima disso, o mais antigo é descartado (um `end` que nunca veio).
const MAX_OPEN: usize = 4096;

#[derive(Default)]
pub(crate) struct OpenSpans {
    next: u32,
    spans: HashMap<u32, (u32, Span)>,
}

fn clip(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// `https://u:s@api.x.com:8443/a?b` → (`https://api.x.com:8443/a`, host,
/// porta). A query e as credenciais ficam de fora: costumam levar segredos.
fn split_url(url: &str) -> (String, &str, Option<u16>) {
    let full = url.split(['?', '#']).next().unwrap_or(url);
    let (scheme, after_scheme) = full.split_once("://").unwrap_or(("", full));
    let (authority, path) = match after_scheme.find('/') {
        Some(i) => after_scheme.split_at(i),
        None => (after_scheme, ""),
    };
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !port.contains(']') => (host, port.parse().ok()),
        _ => (authority, None),
    };
    let clean = if scheme.is_empty() {
        format!("{authority}{path}")
    } else {
        format!("{scheme}://{authority}{path}")
    };
    (
        clean,
        host.trim_start_matches('[').trim_end_matches(']'),
        port,
    )
}

#[op2(fast)]
pub(crate) fn op_rr_trace_enabled() -> bool {
    oxact_telemetry::enabled()
}

/// Abre um span filho da requisição `scope` (id + 1; 0 = nenhuma) e devolve
/// um identificador (0 = sem span).
#[op2(fast)]
#[smi]
pub(crate) fn op_rr_trace_start(
    state: &mut OpState,
    #[smi] scope: u32,
    #[smi] kind: u32,
    #[string] a: &str,
    #[string] b: &str,
) -> u32 {
    if !oxact_telemetry::enabled() {
        return 0;
    }
    let Some(parent) = scope
        .checked_sub(1)
        .and_then(|id| state.borrow::<Inflight>().span_of(id))
    else {
        return 0;
    };
    let span = match kind {
        KIND_DB => {
            let system = state
                .try_borrow::<crate::data::DbState>()
                .and_then(|s| s.db.as_ref())
                .map_or("other_sql", |db| db.dialect());
            let operation = oxact_telemetry::sql_operation(a);
            tracing::info_span!(
                target: TARGET,
                parent: &parent,
                "db",
                otel.name = %format!("{operation} {system}"),
                otel.kind = "client",
                db.system.name = system,
                db.operation.name = operation,
                db.query.text = clip(a, 2048),
                oxact.db.mode = b,
                otel.status_code = Empty,
                otel.status_description = Empty,
                error.type = Empty,
            )
        }
        KIND_CACHE => tracing::info_span!(
            target: TARGET,
            parent: &parent,
            "cache",
            otel.name = %format!("cache.{a}"),
            oxact.cache.operation = a,
            oxact.cache.key = clip(b, 256),
            oxact.cache.hit = Empty,
            otel.status_code = Empty,
            otel.status_description = Empty,
            error.type = Empty,
        ),
        KIND_FETCH => {
            let (full, host, port) = split_url(b);
            tracing::info_span!(
                target: TARGET,
                parent: &parent,
                "fetch",
                otel.name = a,
                otel.kind = "client",
                http.request.method = a,
                url.full = clip(&full, 2048),
                server.address = host,
                server.port = port,
                http.response.status_code = Empty,
                otel.status_code = Empty,
                otel.status_description = Empty,
                error.type = Empty,
            )
        }
        _ => return 0,
    };
    let open = state.borrow_mut::<OpenSpans>();
    if open.spans.len() >= MAX_OPEN
        && let Some(&oldest) = open.spans.keys().min()
    {
        open.spans.remove(&oldest);
    }
    open.next = open.next.wrapping_add(1).max(1);
    let handle = open.next;
    open.spans.insert(handle, (kind, span));
    handle
}

/// O JS diz como a renderização `scope` sai (ex.: `rsc`: Flight + HTML no
/// modo RSC). Muda o nome e o atributo `oxact.render.kind` do span.
#[op2(fast)]
pub(crate) fn op_rr_trace_render(state: &mut OpState, #[smi] scope: u32, #[string] kind: &str) {
    if !oxact_telemetry::enabled() {
        return;
    }
    let Some(span) = scope.checked_sub(1).and_then(|id| {
        state
            .borrow::<Inflight>()
            .renders
            .get(&id)
            .and_then(|r| r.span.clone())
    }) else {
        return;
    };
    let kind = clip(kind, 32);
    span.record("oxact.render.kind", kind);
    span.record("otel.name", format!("render {kind}"));
}

/// `traceparent` do span (o `fetch` de saída manda adiante).
#[op2]
#[string]
pub(crate) fn op_rr_trace_parent(state: &mut OpState, #[smi] handle: u32) -> String {
    state
        .borrow::<OpenSpans>()
        .spans
        .get(&handle)
        .and_then(|(_, span)| oxact_telemetry::traceparent(span))
        .unwrap_or_default()
}

/// Fecha o span. `status`: no `fetch`, o status HTTP; no `cache.get`, 1 =
/// achou e 0 = não achou; -1 = nada a registrar.
#[op2(fast)]
pub(crate) fn op_rr_trace_end(
    state: &mut OpState,
    #[smi] handle: u32,
    #[smi] status: i32,
    #[string] error: &str,
) {
    let Some((kind, span)) = state.borrow_mut::<OpenSpans>().spans.remove(&handle) else {
        return;
    };
    match kind {
        KIND_FETCH if status > 0 => {
            span.record("http.response.status_code", status);
            if status >= 500 {
                span.record("otel.status_code", "ERROR");
                span.record("error.type", status);
            }
        }
        KIND_CACHE if status >= 0 => {
            span.record("oxact.cache.hit", status == 1);
        }
        _ => {}
    }
    if !error.is_empty() {
        record_error(&span, clip(error, 1024));
        let name = error.split(':').next().unwrap_or("Error");
        span.record("error.type", clip(name, 64));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_parts_without_query() {
        assert_eq!(
            split_url("https://user:x@api.x.com:8443/a/b?token=1#f"),
            (
                "https://api.x.com:8443/a/b".to_owned(),
                "api.x.com",
                Some(8443)
            )
        );
        assert_eq!(
            split_url("http://[::1]:80/"),
            ("http://[::1]:80/".to_owned(), "::1", Some(80))
        );
        assert_eq!(
            split_url("https://x.io"),
            ("https://x.io".to_owned(), "x.io", None)
        );
        assert_eq!(clip("ação", 2), "a");
    }
}
