//! `GET /_oxact/rsc/<caminho>`: o Flight de uma página, para a navegação
//! no cliente no modo RSC (ADR-0014).
//!
//! Passa pelas mesmas regras da página (redirects, rewrites, proxy, policies)
//! antes de qualquer JS, como o `/_oxact/data`. O tipo da resposta é
//! decidido aqui: `text/x-component` para o Flight, JSON para uma instrução
//! ao router do cliente (redirect, ou "navegue de verdade"). Só GET: o
//! servidor nunca recebe Flight do navegador.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use crate::App;

/// Header que o router do cliente manda: um `fetch` do próprio app, não uma
/// navegação do navegador direto para o Flight.
const MARKER: &str = "x-oxact-rsc";

pub(crate) async fn handle(
    State(app): State<Arc<App>>,
    Path(path): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    serve(&app, &format!("/{path}"), uri.query(), &headers).await
}

/// `/_oxact/rsc` sem caminho: a página `/`.
pub(crate) async fn handle_root(
    State(app): State<Arc<App>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    serve(&app, "/", uri.query(), &headers).await
}

async fn serve(app: &Arc<App>, path: &str, query: Option<&str>, headers: &HeaderMap) -> Response {
    if headers.get(MARKER).and_then(|v| v.to_str().ok()) != Some("1") {
        return plain(StatusCode::BAD_REQUEST, "header x-oxact-rsc ausente");
    }
    if path.starts_with("//") || path.contains('\\') {
        return plain(StatusCode::BAD_REQUEST, "caminho inválido");
    }
    let url = match query {
        Some(query) => format!("{path}?{query}"),
        None => path.to_owned(),
    };
    let (url, headers, status) = match crate::edge::navigation_gate(app, &url, headers).await {
        Ok((url, headers)) => (url, headers, None),
        // Policy negou sem redirect: o Flight da página especial (401/403).
        Err(reply) => match denied_status(&reply) {
            Some(status) => (
                // i18n: o caminho interno (com o locale) que o gate calculou.
                reply
                    .get("url")
                    .and_then(Value::as_str)
                    .map_or(url, str::to_owned),
                headers.clone(),
                Some(status),
            ),
            None => return directive(&reply),
        },
    };
    let Ok(uri) = url.parse::<Uri>() else {
        return plain(StatusCode::BAD_REQUEST, "caminho inválido");
    };
    // Telemetria: um span do Flight (a rota já está no span da requisição).
    let route = app.edge.route_of(uri.path());
    let span = crate::observe::span("rsc", route.as_deref().unwrap_or(uri.path()));
    tracing::Instrument::instrument(
        crate::render_with(
            app,
            &uri,
            &headers,
            crate::RenderExtra {
                status,
                flight: true,
                ..Default::default()
            },
        ),
        span,
    )
    .await
}

/// 401 ou 403 de uma policy (sem `redirect`): a página especial em Flight.
fn denied_status(reply: &Value) -> Option<u16> {
    if reply.get("redirect").is_some() || reply.get("document").is_some() {
        return None;
    }
    let status = reply.get("status")?.as_u64()?;
    matches!(status, 401 | 403).then_some(status as u16)
}

/// Instrução para o router do cliente, em JSON (nunca Flight).
pub(crate) fn directive(reply: &Value) -> Response {
    let mut response = (StatusCode::OK, reply.to_string()).into_response();
    let out = response.headers_mut();
    out.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out.insert(header::VARY, HeaderValue::from_static("cookie"));
    response
}

fn plain(status: StatusCode, message: &'static str) -> Response {
    let mut response = (status, json!({ "error": message }).to_string()).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
}
