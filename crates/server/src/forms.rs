//! Formulário sem JS (progressive enhancement).
//!
//! `<form action={minhaAction}>` sai do SSR com `method="post"`, `action=""`
//! (a própria URL) e, como primeiro campo, um input oculto `$ACTION_ID_<id>`.
//! Sem JavaScript, o navegador manda o formulário
//! (`application/x-www-form-urlencoded` ou `multipart/form-data`) para a
//! página. Aqui a action passa pelo mesmo portão do caminho JSON (ADR-0003),
//! na mesma ordem:
//!
//! 1. CSRF pela origem (`Sec-Fetch-Site`/`Origin`): sem JS não há header
//!    próprio. Nada do corpo foi lido.
//! 2. O id da action: só o primeiro campo é lido (até 512 bytes).
//! 3. Action existe, sessão, policy e rate limit. Só então o resto do corpo.
//! 4. Limite do corpo, upload (tamanho, quantidade, tipo pelos bytes) e o JSON
//!    Schema dos campos de texto.
//!
//! Deu certo: 303 para a mesma página (ou para o `redirect()` da action).
//! Validação falhou: a página é renderizada de novo com o estado da action
//! para o `useActionState` (o mesmo `ActionState` que o cliente recebe com JS).
//! Nada aqui usa o Flight (`decodeAction`/`decodeFormState`, ADR-0014): o
//! formato é o do oxact, validado em Rust.

use std::net::IpAddr;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use futures::StreamExt;
use serde_json::{Map, Value, json};

use crate::actions::{self, BODY_LIMIT};
use crate::upload::{self, UploadError};
use crate::{App, RenderExtra};

const PREFIX: &str = "$ACTION_ID_";
/// Campo com a chave do `useActionState` (o React o acrescenta).
const KEY_FIELD: &str = "$ACTION_KEY";
/// O primeiro campo (o id) tem no máximo isto.
const FIRST_FIELD_LIMIT: usize = 512;

/// POST de formulário HTML?
pub(crate) fn is_form(headers: &HeaderMap) -> bool {
    content_type(headers).is_some_and(|ct| {
        ct.starts_with("application/x-www-form-urlencoded") || ct.starts_with("multipart/form-data")
    })
}

fn content_type(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
}

/// O que ainda falta ler do corpo depois do id.
enum Rest {
    Urlencoded {
        read: Vec<u8>,
        stream: axum::body::BodyDataStream,
    },
    Multipart(multer::Multipart<'static>),
}

pub(crate) async fn handle(
    app: &Arc<App>,
    uri: &Uri,
    headers: &HeaderMap,
    body: Body,
    peer: IpAddr,
) -> Response {
    // Com telemetria, um span do formulário e um filho por etapa do portão.
    let span = crate::observe::span("form", uri.path());
    tracing::Instrument::instrument(gated(app, uri, headers, body, peer), span).await
}

async fn gated(
    app: &Arc<App>,
    uri: &Uri,
    headers: &HeaderMap,
    body: Body,
    peer: IpAddr,
) -> Response {
    use crate::observe::gate as step;
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    // 1. CSRF: mesma origem.
    if step("csrf", || oxact_security::check_same_origin(get)).is_err() {
        crate::edge::discard_body(body, headers).await;
        return page_error(StatusCode::FORBIDDEN, "Formulário enviado de outro site.");
    }
    let content_type = content_type(headers).unwrap_or("").to_owned();
    let is_multipart = content_type.starts_with("multipart/form-data");

    // 2. O id da action (primeiro campo).
    let (id, rest) = if is_multipart {
        // O teto definitivo depende da action; até lá vale o maior possível.
        let mut multipart = match upload::multipart(body, &content_type, u64::MAX / 4) {
            Ok(multipart) => multipart,
            Err(_) => return page_error(StatusCode::BAD_REQUEST, "Formulário inválido."),
        };
        let first = upload::first_field(&mut multipart).await.ok().flatten();
        (
            first.and_then(|(name, _)| action_id(&name)),
            Rest::Multipart(multipart),
        )
    } else {
        if actions::declared_too_large(headers, BODY_LIMIT as u64) {
            crate::edge::discard_body(body, headers).await;
            return page_error(StatusCode::PAYLOAD_TOO_LARGE, "Formulário grande demais.");
        }
        let mut stream = body.into_data_stream();
        let mut read = Vec::new();
        while !read.contains(&b'&') && read.len() <= FIRST_FIELD_LIMIT {
            match stream.next().await {
                Some(Ok(chunk)) => read.extend_from_slice(&chunk),
                Some(Err(_)) => {
                    return page_error(StatusCode::BAD_REQUEST, "Formulário incompleto.");
                }
                None => break,
            }
        }
        let first = read.split(|&b| b == b'&').next().unwrap_or_default();
        let id = form_urlencoded::parse(first)
            .next()
            .and_then(|(name, _)| action_id(&name));
        (id, Rest::Urlencoded { read, stream })
    };
    // Sem `$ACTION_ID_` no primeiro campo (formulário escrito à mão, ou o
    // `$ACTION_REF_` do Flight): 405, sem ler o resto e sem JS. Página só
    // recebe POST de action do oxact (ADR-0014).
    let Some(id) = id else {
        discard(rest, headers).await;
        return crate::method_not_allowed();
    };

    // 3. Action, sessão, policy e rate limit, antes do resto do corpo.
    let manifest = match actions::manifest(app).await {
        Ok(manifest) => manifest,
        Err(_) => return page_error(StatusCode::INTERNAL_SERVER_ERROR, "Erro interno."),
    };
    let Some(entry) = manifest.get(&id) else {
        discard(rest, headers).await;
        return page_error(
            StatusCode::NOT_FOUND,
            "Esta ação não existe mais. Recarregue a página.",
        );
    };
    let session = match actions::gate(app, &id, entry, headers, peer) {
        Ok(session) => session,
        Err(denied) => {
            discard(rest, headers).await;
            let status = denied.status();
            let message = match status {
                StatusCode::UNAUTHORIZED => "Entre na sua conta para enviar este formulário.",
                StatusCode::FORBIDDEN => "Você não tem permissão para esta ação.",
                StatusCode::TOO_MANY_REQUESTS => {
                    "Muitas tentativas. Espere um pouco e tente de novo."
                }
                _ => "Não foi possível enviar o formulário.",
            };
            return page_error(status, message);
        }
    };

    // 4. O resto do corpo.
    let (mut fields, received) = match rest {
        Rest::Urlencoded {
            mut read,
            mut stream,
        } => {
            while let Some(chunk) = stream.next().await {
                let Ok(chunk) = chunk else {
                    return page_error(StatusCode::BAD_REQUEST, "Formulário incompleto.");
                };
                if read.len() + chunk.len() > BODY_LIMIT {
                    return page_error(StatusCode::PAYLOAD_TOO_LARGE, "Formulário grande demais.");
                }
                read.extend_from_slice(&chunk);
            }
            (upload::parse_urlencoded(&read), None)
        }
        Rest::Multipart(multipart) => {
            let limit = entry.upload.as_ref().map_or(0, |u| u.max_bytes);
            if actions::declared_too_large(headers, limit + upload::FIELDS_LIMIT + 64 * 1024) {
                return page_error(StatusCode::PAYLOAD_TOO_LARGE, "Arquivos grandes demais.");
            }
            match upload::receive_partial(
                multipart,
                entry.upload.as_ref(),
                &entry.file_fields,
                Map::new(),
            )
            .await
            {
                Ok(mut received) => (std::mem::take(&mut received.fields), Some(received)),
                Err((error, fields)) => {
                    let key = fields
                        .get(KEY_FIELD)
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    return upload_failure(app, uri, headers, &id, key, &error).await;
                }
            }
        }
    };
    let key = match fields.remove(KEY_FIELD) {
        Some(Value::String(key)) => Some(key),
        _ => None,
    };
    let input = Value::Object(fields);

    // 5. JSON Schema (com arquivos, só os campos de texto).
    if let Err(issues) = step("schema", || entry.validate(&input, received.is_some())) {
        let state = json!({ "ok": false, "error": { "code": "validation", "message": "dados inválidos", "issues": issues } });
        return rerender(app, uri, headers, &id, key, state).await;
    }

    // 6. A action.
    let files = received
        .as_ref()
        .map_or(Value::Array(Vec::new()), upload::Received::files_json);
    let reply = match actions::invoke(app, &id, input, files, session.as_ref()).await {
        Ok(reply) => reply,
        Err(_) => return page_error(StatusCode::INTERNAL_SERVER_ERROR, "Erro interno."),
    };
    drop(received);

    if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        let cookie = match actions::session_change(app, &reply, session.as_ref()) {
            Ok(change) => change.map(|(cookie, _)| cookie),
            Err(_) => return page_error(StatusCode::INTERNAL_SERVER_ERROR, "Erro interno."),
        };
        let here = uri
            .path_and_query()
            .map_or_else(|| uri.path().to_owned(), |pq| pq.as_str().to_owned());
        let target = reply
            .get("redirect")
            .and_then(Value::as_str)
            .filter(|url| safe_location(url))
            .unwrap_or(&here);
        return see_other(target, cookie);
    }
    let error = reply
        .get("error")
        .cloned()
        .unwrap_or_else(|| json!({ "code": "internal" }));
    let code = error
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("internal")
        .to_owned();
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .map_or_else(|| default_message(&code).to_owned(), str::to_owned);
    let mut state = json!({ "ok": false, "error": { "code": code, "message": message } });
    if let Some(issues) = error
        .get("issues")
        .filter(|i| i.as_array().is_some_and(|a| !a.is_empty()))
    {
        state["error"]["issues"] = issues.clone();
    }
    rerender(app, uri, headers, &id, key, state).await
}

/// Descarta o resto de um corpo recusado (ver `edge::discard_body`).
async fn discard(rest: Rest, headers: &HeaderMap) {
    match rest {
        Rest::Urlencoded { stream, .. } => {
            crate::edge::discard_body(Body::from_stream(stream), headers).await;
        }
        Rest::Multipart(mut multipart) => {
            let drain = async {
                let mut total = 0usize;
                while let Ok(Some(mut field)) = multipart.next_field().await {
                    while let Ok(Some(chunk)) = field.chunk().await {
                        total += chunk.len();
                        if total > 8 * 1024 * 1024 {
                            return;
                        }
                    }
                }
            };
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), drain).await;
        }
    }
}

fn action_id(name: &str) -> Option<String> {
    name.strip_prefix(PREFIX)
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .map(str::to_owned)
}

fn default_message(code: &str) -> &'static str {
    match code {
        "validation" => "dados inválidos",
        "payload_too_large" => "arquivos grandes demais",
        _ => "erro interno",
    }
}

/// Destino aceito no `Location`: caminho local ou URL http(s).
fn safe_location(url: &str) -> bool {
    let local = url.starts_with('/') && !url.starts_with("//") && !url.starts_with("/\\");
    let absolute = url.starts_with("https://") || url.starts_with("http://");
    (local || absolute) && HeaderValue::from_str(url).is_ok()
}

async fn upload_failure(
    app: &Arc<App>,
    uri: &Uri,
    headers: &HeaderMap,
    id: &str,
    key: Option<String>,
    error: &UploadError,
) -> Response {
    let (status, code, message, issues) = error.parts();
    if matches!(
        status,
        StatusCode::BAD_REQUEST | StatusCode::INTERNAL_SERVER_ERROR
    ) {
        return page_error(status, "Formulário inválido.");
    }
    let mut state = json!({ "ok": false, "error": { "code": code, "message": message } });
    if let Some(issues) = issues {
        state["error"]["issues"] = issues;
    }
    rerender(app, uri, headers, id, key, state).await
}

/// A página de novo, com o estado da action para o `useActionState`. Nunca
/// vem nem vai para o cache.
async fn rerender(
    app: &Arc<App>,
    uri: &Uri,
    headers: &HeaderMap,
    id: &str,
    key: Option<String>,
    state: Value,
) -> Response {
    // O formato do `formState` do React: [estado, chave, id, argumentos ligados].
    let form_state = json!([state, key.unwrap_or_default(), id, 0]);
    let mut response = crate::render_with(
        app,
        uri,
        headers,
        RenderExtra {
            form_state: Some(Box::new(form_state)),
            ..Default::default()
        },
    )
    .await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response.headers_mut().remove("x-oxact-cache");
    response
}

fn see_other(location: &str, cookie: Option<String>) -> Response {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(location) {
        headers.insert(header::LOCATION, value);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(cookie) = cookie.and_then(|c| HeaderValue::from_str(&c).ok()) {
        headers.insert(header::SET_COOKIE, cookie);
    }
    response
}

/// Erro antes da action (CSRF, policy, limite): uma página curta, sem JS.
fn page_error(status: StatusCode, message: &str) -> Response {
    let escaped = message
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let html = format!(
        "<!doctype html><html lang=\"pt-BR\"><meta charset=\"utf-8\"><title>{}</title>\
         <p>{escaped}</p><p><a href=\"/\">Início</a></p></html>",
        status.as_u16()
    );
    let mut response = (status, html).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
