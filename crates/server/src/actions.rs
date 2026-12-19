//! `POST /_oxact/action/{id}`: a camada de segurança das server actions
//! (ADR-0003). Nenhum código JS da aplicação roda antes de todas as checagens.

// As etapas do portão devolvem a resposta de recusa já pronta (o caminho de
// erro é o raro); pôr cada `Response` numa caixa só esconderia isso.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use oxact_runtime::RenderPool;
use oxact_security::session::{self, Session};
use oxact_security::{Policy, Quota, Schema, check_csrf};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::App;

pub(crate) const BODY_LIMIT: usize = 1024 * 1024;

pub(crate) struct ActionEntry {
    pub(crate) policy: Policy,
    pub(crate) rate: Quota,
    schema: Schema,
    /// `upload` da action: só assim ela aceita `multipart/form-data`.
    pub(crate) upload: Option<crate::upload::UploadPolicy>,
    /// Campos de arquivo do schema (`z.file()`).
    pub(crate) file_fields: Vec<crate::upload::FileField>,
    /// O schema sem os campos de arquivo: valida os campos de texto de um
    /// multipart (os arquivos são checados pelo upload e pelo JS).
    fields_schema: Option<Schema>,
}

impl ActionEntry {
    /// Valida o input. Com arquivos (multipart), só os campos de texto.
    pub(crate) fn validate(
        &self,
        input: &Value,
        multipart: bool,
    ) -> Result<(), Vec<oxact_security::Issue>> {
        match (&self.fields_schema, multipart) {
            (Some(fields), true) => fields.validate(input),
            _ => self.schema.validate(input),
        }
    }
}

pub(crate) type Manifest = HashMap<String, ActionEntry>;

/// Em produção o manifest é lido uma vez; em dev, a cada chamada (HMR).
pub(crate) enum Actions {
    Cached(Arc<Manifest>),
    Live,
}

/// Lê do código de servidor a policy, o rate limit e o JSON Schema de cada
/// action e compila os schemas.
pub(crate) async fn load_manifest(pool: &RenderPool) -> anyhow::Result<Manifest> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Raw {
        id: String,
        policy: Policy,
        rate_limit: Option<Quota>,
        schema: Value,
        #[serde(default)]
        upload: Option<crate::upload::UploadPolicy>,
    }
    let raw: Vec<Raw> = serde_json::from_value(pool.invoke("oxact:actions", Value::Null).await?)?;
    raw.into_iter()
        .map(|entry| {
            let schema = Schema::compile(&entry.schema)
                .map_err(|e| anyhow::anyhow!("action {}: {e}", entry.id))?;
            let file_fields = crate::upload::file_fields(&entry.schema);
            let fields_schema = if file_fields.is_empty() {
                None
            } else {
                let rest = crate::upload::without_files(&entry.schema, &file_fields);
                Some(
                    Schema::compile(&rest)
                        .map_err(|e| anyhow::anyhow!("action {}: {e}", entry.id))?,
                )
            };
            Ok((
                entry.id,
                ActionEntry {
                    policy: entry.policy,
                    rate: entry.rate_limit.unwrap_or_default(),
                    schema,
                    upload: entry.upload,
                    file_fields,
                    fields_schema,
                },
            ))
        })
        .collect()
}

pub(crate) struct Security {
    /// A chave atual e as antigas (só verificam): rotação sem derrubar ninguém.
    pub keys: oxact_security::SessionKeys,
    /// Draft mode (preview): assina o cookie `rr_draft`. Chave derivada com
    /// outro rótulo: nunca vale como sessão, nem o contrário.
    pub draft: oxact_security::draft::DraftKey,
    pub rate: oxact_security::RateLimiter,
    pub secure_cookies: bool,
    pub session_ttl_secs: i64,
    /// Renova o cookie quando passa da metade da vida (`crate::sessions`).
    pub sliding: bool,
    /// Sessões revogadas (`session.revoke()`, `revokeAll`).
    pub revocations: Arc<dyn oxact_security::RevocationStore>,
}

impl Security {
    /// A sessão do cookie: assinada por uma chave do chaveiro, dentro do prazo
    /// e não revogada.
    pub fn session(&self, headers: &HeaderMap) -> Option<Session> {
        let cookies = headers.get(header::COOKIE)?.to_str().ok()?;
        let now = now();
        let decoded = self.keys.decode(session::cookie_value(cookies)?, now)?;
        (!self.revocations.is_revoked(&decoded.session, now)).then_some(decoded.session)
    }
}

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

pub(crate) fn session_view(session: &Session) -> Value {
    json!({ "user": session.user, "data": session.data })
}

pub(crate) fn error(status: StatusCode, code: &str, message: &str) -> Response {
    json_response(
        status,
        &json!({ "ok": false, "error": { "code": code, "message": message } }),
        None,
    )
}

fn json_response(status: StatusCode, body: &Value, set_cookie: Option<String>) -> Response {
    let mut response = (status, body.to_string()).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(cookie) = set_cookie.and_then(|c| HeaderValue::from_str(&c).ok()) {
        headers.insert(header::SET_COOKIE, cookie);
    }
    response
}

/// 429 no formato das actions (o cliente lê o `code`).
pub(crate) fn rate_limited() -> Response {
    error(
        StatusCode::TOO_MANY_REQUESTS,
        "rate_limited",
        "muitas requisições",
    )
}

pub(crate) fn status_for(code: &str) -> StatusCode {
    match code {
        "payload_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "validation" => StatusCode::UNPROCESSABLE_ENTITY,
        "unauthenticated" => StatusCode::UNAUTHORIZED,
        "forbidden" | "csrf" => StatusCode::FORBIDDEN,
        "not_found" => StatusCode::NOT_FOUND,
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "action" | "bad_request" => StatusCode::BAD_REQUEST,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// O manifest das actions (em dev, lido de novo a cada chamada).
pub(crate) async fn manifest(app: &App) -> Result<Arc<Manifest>, Response> {
    match &app.actions {
        Actions::Cached(manifest) => Ok(Arc::clone(manifest)),
        Actions::Live => match load_manifest(&app.pool).await {
            Ok(manifest) => Ok(Arc::new(manifest)),
            Err(e) => {
                tracing::error!(error = %e, "manifest de actions");
                Err(error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "erro interno",
                ))
            }
        },
    }
}

/// Sessão, policy e rate limit de uma action (o CSRF vem antes). Nada do
/// corpo foi lido ainda.
pub(crate) fn gate(
    app: &App,
    id: &str,
    entry: &ActionEntry,
    headers: &HeaderMap,
    peer: std::net::IpAddr,
) -> Result<Option<Session>, Response> {
    use crate::observe::gate as step;
    let session = app.security.session(headers);
    if let Err(denied) = step("policy", || entry.policy.check(session.as_ref())) {
        let code = match denied {
            oxact_security::Denied::Unauthenticated => "unauthenticated",
            oxact_security::Denied::Forbidden => "forbidden",
        };
        return Err(error(status_for(code), code, &denied.to_string()));
    }
    // Rate limit por IP e action. Atrás de um proxy confiável, o IP vem do
    // `X-Forwarded-For` (senão todos os usuários dividiriam uma cota só).
    let ip = app.client_ip(peer, headers);
    let allowed = |ok: bool| if ok { Ok(()) } else { Err(()) };
    if step("rate_limit", || {
        allowed(app.security.rate.check(id, entry.rate, ip))
    })
    .is_err()
    {
        return Err(rate_limited());
    }
    Ok(session)
}

/// `Content-Length` acima de `limit`: 413 sem ler nada do corpo.
pub(crate) fn declared_too_large(headers: &HeaderMap, limit: u64) -> bool {
    headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .is_some_and(|length| length > limit)
}

fn too_large(limit: u64) -> Response {
    error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "payload_too_large",
        &format!("corpo maior que {} KiB", limit / 1024),
    )
}

/// Lê o corpo até `limit` bytes; `Err` com o 413 (ou 400) já pronto.
pub(crate) async fn read_limited(
    body: axum::body::Body,
    limit: usize,
) -> Result<bytes::Bytes, Response> {
    use futures::StreamExt;
    let mut stream = body.into_data_stream();
    let mut out = bytes::BytesMut::new();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "corpo incompleto",
            ));
        };
        if out.len() + chunk.len() > limit {
            // Sem `Content-Length` (o declarado já foi checado antes): o
            // excedente não é lido, e a conexão fecha.
            return Err(too_large(limit as u64));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out.freeze())
}

/// Erro de upload no formato das actions.
pub(crate) fn upload_error(e: &crate::upload::UploadError) -> Response {
    let (status, code, message, issues) = e.parts();
    let mut value = json!({ "ok": false, "error": { "code": code, "message": message } });
    if let Some(issues) = issues {
        value["error"]["issues"] = issues;
    }
    json_response(status, &value, None)
}

fn validation(issues: &[oxact_security::Issue]) -> Response {
    json_response(
        StatusCode::UNPROCESSABLE_ENTITY,
        &json!({ "ok": false, "error": { "code": "validation", "message": "dados inválidos", "issues": issues } }),
        None,
    )
}

/// Chama a action no JS (tudo já validado). `files`: os arquivos recebidos,
/// por token; eles existem enquanto `received` não for solto.
pub(crate) async fn invoke(
    app: &App,
    id: &str,
    input: Value,
    files: Value,
    session: Option<&Session>,
) -> Result<Value, Response> {
    let payload =
        json!({ "id": id, "input": input, "files": files, "session": session.map(session_view) });
    app.pool.invoke("oxact:action", payload).await.map_err(|e| {
        tracing::error!(error = %e, action = %id, "action falhou");
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "erro interno",
        )
    })
}

/// Tudo o que vem antes do corpo: limite declarado, CSRF, tipo, action,
/// sessão, policy e rate limit. Nenhum byte do corpo foi lido.
async fn gatekeep(
    app: &App,
    id: &str,
    headers: &HeaderMap,
    content_type: &str,
    multipart: bool,
    peer: std::net::IpAddr,
) -> Result<(Arc<Manifest>, Option<Session>), Response> {
    use crate::observe::gate as step;
    let ok_if = |ok: bool| if ok { Ok(()) } else { Err(()) };
    let header_value = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    // 0. JSON maior que o limite, pelo `Content-Length`.
    if step("payload", || {
        ok_if(multipart || !declared_too_large(headers, BODY_LIMIT as u64))
    })
    .is_err()
    {
        return Err(too_large(BODY_LIMIT as u64));
    }
    // 1. CSRF: header próprio + mesma origem.
    if let Err(e) = step("csrf", || check_csrf(header_value)) {
        return Err(error(StatusCode::FORBIDDEN, "csrf", &e.to_string()));
    }
    if step("content_type", || {
        ok_if(multipart || content_type.starts_with("application/json"))
    })
    .is_err()
    {
        return Err(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "bad_request",
            "use application/json",
        ));
    }
    // 2. A action existe?
    let manifest = manifest(app).await?;
    let Ok(entry) = step("action", || manifest.get(id).ok_or(())) else {
        return Err(error(
            StatusCode::NOT_FOUND,
            "not_found",
            "action desconhecida",
        ));
    };
    // 3 e 4. Sessão, policy e rate limit.
    let session = gate(app, id, entry, headers, peer)?;
    if multipart {
        let Some(upload) = entry.upload.as_ref() else {
            return Err(error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "bad_request",
                "esta action não aceita arquivos (declare `upload`)",
            ));
        };
        let limit = upload.max_bytes + crate::upload::FIELDS_LIMIT;
        if declared_too_large(headers, limit + 64 * 1024) {
            return Err(too_large(limit));
        }
    }
    Ok((manifest, session))
}

pub(crate) async fn handle(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Response {
    // Com telemetria, um span por action e um filho por etapa do portão.
    let span = crate::observe::span("action", &id);
    tracing::Instrument::instrument(gated(app, peer, id, request), span).await
}

async fn gated(
    app: Arc<App>,
    peer: SocketAddr,
    id: String,
    request: axum::extract::Request,
) -> Response {
    use crate::observe::gate as step;
    let (parts, body) = request.into_parts();
    let headers = &parts.headers;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let multipart = content_type.starts_with("multipart/form-data");

    let (manifest, session) =
        match gatekeep(&app, &id, headers, &content_type, multipart, peer.ip()).await {
            Ok(passed) => passed,
            Err(response) => {
                // Recusada sem ler o corpo; o resto é descartado só para o
                // cliente conseguir ler a resposta.
                crate::edge::discard_body(body, headers).await;
                return response;
            }
        };
    let Some(entry) = manifest.get(&id) else {
        return error(StatusCode::NOT_FOUND, "not_found", "action desconhecida");
    };

    // 5. Corpo: JSON com `input`, ou multipart com campos e arquivos.
    let (input, received) = if let Some(upload) = entry.upload.as_ref().filter(|_| multipart) {
        let received = match crate::upload::multipart(body, &content_type, upload.max_bytes) {
            Ok(multipart) => {
                crate::upload::receive(multipart, Some(upload), &entry.file_fields, Map::new())
                    .await
            }
            Err(e) => Err(e),
        };
        match received {
            Ok(received) => (Value::Object(received.fields.clone()), Some(received)),
            Err(e) => return upload_error(&e),
        }
    } else {
        let body = match read_limited(body, BODY_LIMIT).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        #[derive(Deserialize)]
        struct Body {
            input: Value,
        }
        let Ok(Body { input }) = step("json", || serde_json::from_slice::<Body>(&body)) else {
            return error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "corpo JSON inválido",
            );
        };
        (input, None)
    };
    // 6. JSON Schema (com arquivos, só os campos de texto).
    if let Err(issues) = step("schema", || entry.validate(&input, received.is_some())) {
        return validation(&issues);
    }

    // 7. Só agora o JS roda.
    let files = received.as_ref().map_or(
        Value::Array(Vec::new()),
        crate::upload::Received::files_json,
    );
    let reply = match invoke(&app, &id, input, files, session.as_ref()).await {
        Ok(reply) => reply,
        Err(response) => return response,
    };
    drop(received);
    apply_reply(&app, reply, session.as_ref())
}

/// O cookie de sessão que a resposta da action pede (signIn, signOut,
/// revoke) e a sessão nova para o cliente: `Ok(None)` se a sessão não mudou.
/// `current` é a sessão com que a action rodou.
pub(crate) fn session_change(
    app: &App,
    reply: &Value,
    current: Option<&Session>,
) -> Result<Option<(String, Value)>, Response> {
    // `revokeAll` antes: um `signIn` na mesma action abre uma sessão depois dele.
    crate::sessions::revoke_all(app, reply);
    match reply.pointer("/session/type").and_then(Value::as_str) {
        Some("signIn") => {
            let user = reply
                .pointer("/session/user")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let data = reply
                .pointer("/session/data")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let session = Session::issue(
                user.to_owned(),
                data,
                now() + app.security.session_ttl_secs,
                crate::sessions::now_ms(),
            );
            let value = app.security.keys.encode(&session);
            if value.len() > 3800 {
                return Err(error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "sessão grande demais",
                ));
            }
            let cookie = session::set_cookie(
                Some(&value),
                app.security.session_ttl_secs,
                app.security.secure_cookies,
            );
            Ok(Some((cookie, session_view(&session))))
        }
        Some("signOut") => Ok(Some((
            session::set_cookie(None, 0, app.security.secure_cookies),
            Value::Null,
        ))),
        Some("revoke") => {
            crate::sessions::revoke(app, current);
            Ok(Some((
                session::set_cookie(None, 0, app.security.secure_cookies),
                Value::Null,
            )))
        }
        _ => Ok(None),
    }
}

/// Converte a resposta do JS em HTTP, assinando a sessão se ela mudou.
fn apply_reply(app: &App, reply: Value, current: Option<&Session>) -> Response {
    let ok = reply.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let mut body = json!({ "ok": ok });

    if ok {
        body["data"] = reply.get("data").cloned().unwrap_or(Value::Null);
        if let Some(redirect) = reply.get("redirect").and_then(Value::as_str) {
            body["redirect"] = Value::String(redirect.to_owned());
        }
        let mut set_cookie = None;
        match session_change(app, &reply, current) {
            Ok(Some((cookie, session))) => {
                set_cookie = Some(cookie);
                body["session"] = session;
            }
            Ok(None) => {}
            Err(response) => return response,
        }
        return json_response(StatusCode::OK, &body, set_cookie);
    }

    let error_value = reply
        .get("error")
        .cloned()
        .unwrap_or_else(|| json!({ "code": "internal" }));
    let code = error_value
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("internal");
    body["error"] = error_value.clone();
    json_response(status_for(code), &body, None)
}

/// `GET /_oxact/data?url=/rota`: dados do loader para a navegação no
/// cliente. Só caminhos locais; resposta privada e sem cache.
pub(crate) async fn data(
    State(app): State<Arc<App>>,
    axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if headers.get("x-oxact-data").and_then(|v| v.to_str().ok()) != Some("1") {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "header x-oxact-data ausente",
        );
    }
    let Some(url) = query
        .get("url")
        .filter(|u| u.starts_with('/') && !u.starts_with("//"))
    else {
        return error(StatusCode::BAD_REQUEST, "bad_request", "url inválida");
    };
    // Redirects, proxy e policy da rota valem também na navegação no cliente.
    let (url, request_headers) = match crate::edge::data_gate(&app, url, &headers).await {
        Ok(gate) => gate,
        Err(reply) => {
            let mut response = json_response(StatusCode::OK, &reply, None);
            response
                .headers_mut()
                .insert(header::VARY, HeaderValue::from_static("cookie"));
            return response;
        }
    };
    let session = app.security.session(&headers);
    // Rotas paralelas: os dados de um slot (o id vem do cliente; o JS só o
    // procura na tabela).
    let slot = query.get("slot").filter(|s| s.len() <= 512);
    let payload = json!({
        "url": url,
        "session": session.as_ref().map(session_view),
        "headers": request_headers,
        "slot": slot,
    });
    match app.pool.invoke("oxact:loader", payload).await {
        Ok(value) => {
            let status = value
                .get("status")
                .and_then(Value::as_u64)
                .and_then(|s| u16::try_from(s).ok())
                .and_then(|s| StatusCode::from_u16(s).ok())
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut response = json_response(status, &value, None);
            response
                .headers_mut()
                .insert(header::VARY, HeaderValue::from_static("cookie"));
            response
        }
        Err(e) => {
            tracing::error!(error = %e, %url, "loader falhou");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "erro interno",
            )
        }
    }
}
