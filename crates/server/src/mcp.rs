//! MCP do `oxact dev`: `POST /_oxact/mcp` (Streamable HTTP, JSON-RPC
//! 2.0, respostas em `application/json`). Só existe em dev e só responde a
//! `localhost`: o IP do socket precisa ser de loopback, e `Host`/`Origin`
//! também (contra DNS rebinding).
//!
//! Ferramentas: rotas (tipo, policy e cache), últimos erros de SSR com a stack
//! passada pelos source maps do Vite, logs do servidor e do navegador, cache
//! e ISR, tempo por rota, config resolvida e o último build.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use crate::App;
use crate::devtools;

/// Versões do protocolo que este servidor fala (a primeira é a preferida).
const VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY: usize = 1024 * 1024;

/// O que o MCP precisa saber do dev server.
pub(crate) struct DevInfo {
    pub app_dir: PathBuf,
    pub vite_origin: String,
    pub client: reqwest::Client,
}

fn is_local_host(value: &str) -> bool {
    let host = value
        .trim_start_matches("http://")
        .trim_start_matches("https://");
    let host = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

/// Só o próprio computador: socket de loopback e `Host`/`Origin` locais.
pub(crate) fn local_only(peer: IpAddr, headers: &HeaderMap) -> bool {
    let get = |name| {
        headers
            .get(name)
            .and_then(|v: &HeaderValue| v.to_str().ok())
    };
    peer.is_loopback()
        && get(header::HOST).is_some_and(is_local_host)
        && get(header::ORIGIN).is_none_or(|origin| origin == "null" || is_local_host(origin))
}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not Found").into_response()
}

fn json(status: StatusCode, value: &Value) -> Response {
    let mut response = (status, value.to_string()).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// `GET`/`POST`/`DELETE /_oxact/mcp`.
pub(crate) async fn handle(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(dev) = app.dev.as_ref() else {
        return not_found();
    };
    if !local_only(peer.ip(), &headers) {
        return (StatusCode::FORBIDDEN, "MCP do oxact dev: só localhost").into_response();
    }
    match method {
        // Sem mensagens iniciadas pelo servidor: nada de stream SSE.
        Method::GET => return (StatusCode::METHOD_NOT_ALLOWED, "use POST").into_response(),
        Method::DELETE => return StatusCode::OK.into_response(),
        Method::POST => {}
        _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
    if body.len() > MAX_BODY {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return json(
            StatusCode::BAD_REQUEST,
            &rpc_error(&Value::Null, -32700, "JSON inválido"),
        );
    };
    // Lote (versões antigas do protocolo): uma resposta por pedido.
    if let Value::Array(batch) = message {
        let mut replies = Vec::new();
        for item in batch {
            if let Some(reply) = dispatch(&app, dev, item).await {
                replies.push(reply);
            }
        }
        return if replies.is_empty() {
            StatusCode::ACCEPTED.into_response()
        } else {
            json(StatusCode::OK, &Value::Array(replies))
        };
    }
    let initialize = message.get("method").and_then(Value::as_str) == Some("initialize");
    match dispatch(&app, dev, message).await {
        None => StatusCode::ACCEPTED.into_response(),
        Some(reply) => {
            let mut response = json(StatusCode::OK, &reply);
            if initialize && let Ok(id) = HeaderValue::from_str(&oxact_security::nonce()) {
                response.headers_mut().insert("mcp-session-id", id);
            }
            response
        }
    }
}

/// Uma mensagem JSON-RPC; `None` para notificações (sem `id`).
async fn dispatch(app: &Arc<App>, dev: &DevInfo, message: Value) -> Option<Value> {
    let id = message.get("id").cloned();
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let Some(id) = id else {
        // `notifications/initialized`, `notifications/cancelled`...
        return None;
    };
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str);
            let version = asked
                .filter(|v| VERSIONS.contains(v))
                .unwrap_or(VERSIONS[0]);
            Ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "oxact-dev", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Servidor de desenvolvimento do oxact (React SSR num binário Rust com V8). \
                    Use list_routes para ver as rotas de app/, get_errors depois de um erro de SSR, \
                    get_logs para o terminal e o console do navegador, e get_config/get_build_report \
                    para a config e o último build. Convenções do framework: AGENTS.md do app."
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call(app, dev, name, &arguments).await {
                Ok(value) => Ok(json!({
                    "content": [{ "type": "text", "text": serde_json::to_string_pretty(&value).unwrap_or_default() }],
                    "structuredContent": value,
                })),
                Err(ToolError::Unknown) => {
                    Err((-32602, format!("ferramenta desconhecida: {name}")))
                }
                Err(ToolError::Failed(message)) => Ok(json!({
                    "content": [{ "type": "text", "text": message }],
                    "isError": true,
                })),
            }
        }
        _ => Err((-32601, format!("método não suportado: {method}"))),
    };
    Some(match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => rpc_error(&id, code, &message),
    })
}

fn tool(name: &str, description: &str, properties: Value) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "additionalProperties": false },
    })
}

fn tools() -> Vec<Value> {
    let limit = json!({ "type": "integer", "minimum": 1, "maximum": 500, "description": "Quantos itens (os mais recentes)." });
    vec![
        tool(
            "list_routes",
            "Rotas de app/: caminho, tipo (página, route handler, arquivo), arquivos, policy, cache (ISR/SSG), loader, hidratação, slots (@slot e rotas interceptadas) e a config de i18n.",
            json!({}),
        ),
        tool(
            "get_errors",
            "Últimos erros: do SSR (stack passada pelos source maps do Vite) e do navegador.",
            json!({ "limit": limit }),
        ),
        tool(
            "get_logs",
            "Últimos logs do servidor (Rust), do console do V8 e do console do navegador.",
            json!({
                "limit": limit,
                "source": { "type": "string", "enum": ["all", "server", "console", "browser"] },
                "level": { "type": "string", "enum": ["error", "warn", "info", "debug"], "description": "Este nível ou mais grave." },
                "contains": { "type": "string", "description": "Só as linhas com este texto." },
            }),
        ),
        tool(
            "get_cache_stats",
            "Cache compartilhado (dados de cache.set e páginas do ISR). Em dev o ISR fica desligado.",
            json!({}),
        ),
        tool(
            "get_render_times",
            "Tempo até os headers de cada caminho servido desde o início do dev (quantidade, média, máximo, último status e cache).",
            json!({ "limit": limit, "sort": { "type": "string", "enum": ["total", "avg", "max", "count", "recent"] } }),
        ),
        tool(
            "get_config",
            "oxact.config avaliado (o JSON que o Rust aplica) e as opções HTTP do servidor.",
            json!({}),
        ),
        tool(
            "get_build_report",
            "Último `oxact build`: tamanhos, tempos, páginas pré-renderizadas (SSG) e o peso de cada rota (--analyze).",
            json!({}),
        ),
    ]
}

enum ToolError {
    Unknown,
    Failed(String),
}

fn limit_of(arguments: &Value, default: usize) -> usize {
    arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map_or(default, |n| {
            usize::try_from(n).unwrap_or(default).clamp(1, 500)
        })
}

fn tail<T>(mut list: Vec<T>, limit: usize) -> Vec<T> {
    let skip = list.len().saturating_sub(limit);
    list.drain(..skip);
    list
}

async fn call(
    app: &Arc<App>,
    dev: &DevInfo,
    name: &str,
    arguments: &Value,
) -> Result<Value, ToolError> {
    match name {
        "list_routes" => app
            .pool
            .invoke("oxact:dev-routes", Value::Null)
            .await
            .map_err(|e| ToolError::Failed(format!("rotas: {e}"))),
        "get_errors" => {
            let errors = tail(devtools::errors(), limit_of(arguments, 20));
            let mut out = Vec::with_capacity(errors.len());
            for error in errors {
                let mapped = match (&error.stack, error.source) {
                    (Some(stack), "server" | "console") => source_map(dev, stack).await,
                    _ => None,
                };
                let mut value = serde_json::to_value(&error).unwrap_or_default();
                if let Some(mapped) = mapped {
                    value["stack"] = Value::String(mapped);
                    value["sourceMapped"] = Value::Bool(true);
                }
                out.push(value);
            }
            Ok(json!({ "errors": out }))
        }
        "get_logs" => {
            let source = arguments
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("all");
            let rank = |level: &str| match level {
                "error" => 0,
                "warn" => 1,
                "info" => 2,
                "debug" => 3,
                _ => 4,
            };
            let max = arguments
                .get("level")
                .and_then(Value::as_str)
                .map_or(4, rank);
            let contains = arguments.get("contains").and_then(Value::as_str);
            let logs: Vec<_> = devtools::logs()
                .into_iter()
                .filter(|log| source == "all" || log.source == source)
                .filter(|log| rank(&log.level) <= max)
                .filter(|log| contains.is_none_or(|text| log.message.contains(text)))
                .collect();
            Ok(json!({ "logs": tail(logs, limit_of(arguments, 100)) }))
        }
        "get_cache_stats" => {
            let (entries, bytes) = app.pool.cache().stats();
            Ok(json!({
                "shared": { "entries": entries, "weightedBytes": bytes },
                // L2 atrás da memória (`cache.store`): em dev, sempre só memória.
                "store": app.pool.cache().store_name().unwrap_or("memory"),
                "isr": if app.isr.is_some() { "ligado" } else { "desligado em dev: as páginas são sempre renderizadas (ligue com oxact start)" },
                "fragments": "em dev, <Cached> não guarda nada (o HMR mostra o código novo)",
                "headers": "em produção, x-oxact-cache mostra HIT, STALE ou MISS",
            }))
        }
        "get_render_times" => {
            let mut routes = devtools::routes();
            let avg = |s: &devtools::RouteStat| s.total_ms / s.count.max(1) as f64;
            match arguments
                .get("sort")
                .and_then(Value::as_str)
                .unwrap_or("total")
            {
                "avg" => routes.sort_by(|a, b| avg(&b.1).total_cmp(&avg(&a.1))),
                "max" => routes.sort_by(|a, b| b.1.max_ms.total_cmp(&a.1.max_ms)),
                "count" => routes.sort_by_key(|a| std::cmp::Reverse(a.1.count)),
                "recent" => routes.sort_by_key(|a| std::cmp::Reverse(a.1.last_at)),
                _ => routes.sort_by(|a, b| b.1.total_ms.total_cmp(&a.1.total_ms)),
            }
            routes.truncate(limit_of(arguments, 50));
            let list: Vec<Value> = routes
                .into_iter()
                .map(|(path, stat)| {
                    json!({
                        "path": path,
                        "method": stat.method,
                        "count": stat.count,
                        "avgMs": (avg(&stat) * 100.0).round() / 100.0,
                        "maxMs": (stat.max_ms * 100.0).round() / 100.0,
                        "lastMs": (stat.last_ms * 100.0).round() / 100.0,
                        "lastStatus": stat.last_status,
                        "lastCache": stat.last_cache,
                    })
                })
                .collect();
            Ok(
                json!({ "note": "tempo até os headers (no streaming, até o shell)", "routes": list }),
            )
        }
        "get_config" => {
            let config = fetch_json(dev, "/__oxact/config").await;
            let options = &app.options;
            Ok(json!({
                "config": config.unwrap_or(Value::Null),
                "server": {
                    "trustedProxies": options.trusted_proxies.iter().map(|c| format!("{c:?}")).collect::<Vec<_>>(),
                    "compression": options.compression.enabled,
                    "rateLimit": options.rate_limit.map(|q| format!("{q:?}")),
                    "csp": "desligada em dev (o Vite injeta scripts)",
                },
                "appDir": dev.app_dir.display().to_string(),
                "vite": dev.vite_origin,
            }))
        }
        "get_build_report" => Ok(build_report(dev)),
        _ => Err(ToolError::Unknown),
    }
}

async fn fetch_json(dev: &DevInfo, path: &str) -> Option<Value> {
    let response = dev
        .client
        .get(format!("{}{path}", dev.vite_origin))
        .send()
        .await
        .ok()?;
    serde_json::from_str(&response.text().await.ok()?).ok()
}

/// A stack com os arquivos e linhas do código-fonte (o Vite tem os mapas).
async fn source_map(dev: &DevInfo, stack: &str) -> Option<String> {
    let response = dev
        .client
        .post(format!("{}/__oxact/stack", dev.vite_origin))
        .body(stack.to_owned())
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.text().await.ok().filter(|text| text != stack)
}

fn read_json(path: &std::path::Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn build_report(dev: &DevInfo) -> Value {
    let dist = dev.app_dir.join("dist");
    let Some(build) = read_json(&dist.join("build-report.json")) else {
        return json!({ "build": null, "note": "nenhum build ainda: rode `oxact build` (com --analyze para o peso por rota)" });
    };
    let prerendered: Vec<Value> = read_json(&dist.join("server/prerender/manifest.json"))
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .map(|page| {
            let meta = &page["meta"];
            json!({ "url": meta["url"], "revalidate": meta["revalidate"], "tags": meta["tags"] })
        })
        .collect();
    // Rotas e arquivos de cada uma, como o plugin os viu no build.
    let routes = read_json(&dist.join("client/.vite/oxact.json"))
        .and_then(|v| v.get("routes").cloned())
        .unwrap_or(Value::Null);
    json!({ "build": build, "prerendered": prerendered, "routes": routes })
}

/// `POST /_oxact/dev/log`: o console do navegador em dev (beacon).
pub(crate) async fn browser_log(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if app.dev.is_none() || !local_only(peer.ip(), &headers) || body.len() > 64 * 1024 {
        return not_found();
    }
    let Ok(value) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let text = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(|s| s.chars().take(8000).collect::<String>())
    };
    let level = match text("level").as_deref() {
        Some("error") => "error",
        Some("warn") => "warn",
        Some("debug") => "debug",
        _ => "info",
    };
    devtools::browser(
        level,
        text("message").unwrap_or_default(),
        text("stack"),
        text("url"),
    );
    StatusCode::NO_CONTENT.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_localhost() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("localhost:3000"));
        let local: IpAddr = [127, 0, 0, 1].into();
        assert!(local_only(local, &headers));
        assert!(!local_only([10, 0, 0, 2].into(), &headers), "outro IP");
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://evil.example"),
        );
        assert!(!local_only(local, &headers), "página de outro site");
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:3000"),
        );
        assert!(local_only(local, &headers));
        headers.insert(header::HOST, HeaderValue::from_static("evil.example:3000"));
        assert!(!local_only(local, &headers), "DNS rebinding");
        headers.insert(header::HOST, HeaderValue::from_static("[::1]:3000"));
        headers.remove(header::ORIGIN);
        assert!(local_only("::1".parse().unwrap(), &headers));
    }
}
