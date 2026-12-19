//! OpenTelemetry com i18n e draft mode: o span da requisição leva a decisão do
//! i18n (redirect/rewrite, de onde veio o locale, o destino), o locale que a
//! rota vê e a marcação de draft. O `http.route` é o da rota depois do
//! rewrite (`/[lang]/sobre`, não `/[lang]` com `lang = "sobre"`).
//!
//! Arquivo próprio: o subscriber global com OpenTelemetry é deste processo.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::State;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::any_value::Value as Any;
use oxact_server::{
    AppSource, CacheOptions, ExplicitHttp, HttpOptions, SecurityConfig, ServerConfig,
};
use prost::Message;

#[derive(Debug, Clone)]
struct Span {
    name: String,
    trace: String,
    attrs: HashMap<String, String>,
}

type Spans = Arc<Mutex<Vec<Span>>>;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn collect(State(spans): State<Spans>, body: Bytes) -> &'static str {
    let request = ExportTraceServiceRequest::decode(body).expect("protobuf OTLP");
    let mut out = spans.lock().unwrap();
    for resource in request.resource_spans {
        for scope in resource.scope_spans {
            for span in scope.spans {
                let attrs = span
                    .attributes
                    .iter()
                    .map(|kv| {
                        let value = match kv.value.as_ref().and_then(|v| v.value.as_ref()) {
                            Some(Any::StringValue(s)) => s.clone(),
                            Some(Any::IntValue(i)) => i.to_string(),
                            Some(Any::BoolValue(b)) => b.to_string(),
                            Some(Any::DoubleValue(d)) => d.to_string(),
                            other => format!("{other:?}"),
                        };
                        (kv.key.clone(), value)
                    })
                    .collect();
                out.push(Span {
                    name: span.name,
                    trace: hex(&span.trace_id),
                    attrs,
                });
            }
        }
    }
    ""
}

/// A página devolve a URL interna e os headers que o Rust pôs (draft, locale).
const BUNDLE: &str = r#"
  const host = globalThis.__oxact_host;
  globalThis.__oxact_handler = async (id, input) => {
    host.begin(id);
    const lines = (input.headers ?? "").split("\n");
    const header = (name) => { const i = lines.indexOf(name); return i >= 0 && i % 2 === 0 ? lines[i + 1] : ""; };
    await host.chunk(id, `${input.url}|${header("x-oxact-locale")}|${header("x-oxact-draft")}`);
    host.end(id);
  };
  globalThis.__oxact_invoke_handler = async (id, name) => {
    let result = null;
    if (name === "oxact:actions") result = [];
    if (name === "oxact:manifest") {
      result = { routes: [
        { segments: [{ type: "dynamic", name: "lang" }, { type: "static", value: "sobre" }], kind: "page" },
        { segments: [{ type: "dynamic", name: "lang" }], kind: "page" },
      ] };
    }
    host.reply(id, result);
    host.end(id);
  };
"#;

const SECRET: &str = "segredo-do-teste-com-mais-de-32-caracteres";

fn dist() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("oxact-otel-i18n-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("server")).unwrap();
    std::fs::create_dir_all(dir.join("client/.vite")).unwrap();
    std::fs::create_dir_all(dir.join("client/assets")).unwrap();
    std::fs::write(dir.join("server/entry.js"), BUNDLE).unwrap();
    std::fs::write(
        dir.join("server/oxact.json"),
        r#"{"i18n":{"locales":["pt","en"],"defaultLocale":"pt"}}"#,
    )
    .unwrap();
    std::fs::write(dir.join("client/assets/app.js"), "1").unwrap();
    std::fs::write(
        dir.join("client/.vite/manifest.json"),
        r#"{"app":{"file":"assets/app.js","isEntry":true}}"#,
    )
    .unwrap();
    dir
}

fn find<'a>(spans: &'a [Span], trace: &str) -> &'a Span {
    spans
        .iter()
        .find(|s| s.trace == trace && s.attrs.contains_key("http.request.method"))
        .unwrap_or_else(|| {
            let names: Vec<&str> = spans.iter().map(|s| s.name.as_str()).collect();
            panic!("span da requisição do trace {trace} não exportado; vieram {names:?}")
        })
}

fn attr<'a>(span: &'a Span, key: &str) -> Option<&'a str> {
    span.attrs.get(key).map(String::as_str)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn request_span_has_locale_draft_and_the_i18n_decision() {
    let spans: Spans = Arc::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let collector = listener.local_addr().unwrap();
    let router = axum::Router::new()
        .route("/v1/traces", axum::routing::post(collect))
        .with_state(Arc::clone(&spans));
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let guard = oxact_telemetry::init(
        &oxact_telemetry::Settings {
            endpoint: Some(format!("http://{collector}")),
            service_name: Some("teste-i18n".into()),
            ..Default::default()
        },
        vec![],
    );
    assert!(guard.is_enabled());

    let addr: SocketAddr = "127.0.0.1:3542".parse().unwrap();
    let dir = dist();
    let server = tokio::spawn(oxact_server::serve(ServerConfig {
        source: AppSource::Dist(dir.clone()),
        addr,
        workers: 1,
        allow_net: vec![],
        security: SecurityConfig {
            secret: Some(SECRET.into()),
            secure_cookies: false,
            ..SecurityConfig::default()
        },
        database_url: None,
        http_on_isolates: false,
        http: HttpOptions::default(),
        http_explicit: ExplicitHttp::default(),
        cache: CacheOptions::default(),
        cron: Default::default(),
        handoff: None,
    }));
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let base = format!("http://{addr}");
    let deadline = Instant::now() + Duration::from_secs(20);
    while client.get(format!("{base}/x.txt")).send().await.is_err() {
        if server.is_finished() {
            panic!("o servidor parou: {:?}", server.await);
        }
        assert!(Instant::now() < deadline, "servidor não subiu");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let traceparent = |trace: &str| format!("00-{trace}-00f067aa0ba902b7-01");

    // Rewrite: /sobre é o padrão (pt), sem prefixo.
    let rewrite = "1bf92f3577b34da6a3ce929d0e0e4736";
    let response = client
        .get(format!("{base}/sobre"))
        .header("traceparent", traceparent(rewrite))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.text().await.unwrap(), "/pt/sobre|pt|");

    // Redirect negociado pelo Accept-Language.
    let redirect = "2bf92f3577b34da6a3ce929d0e0e4736";
    let response = client
        .get(format!("{base}/"))
        .header("traceparent", traceparent(redirect))
        .header("accept-language", "en-US,en;q=0.9")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 307);
    assert_eq!(response.headers()["location"], "/en");

    // Draft mode: cookie assinado com a chave do segredo do servidor.
    let draft = "3bf92f3577b34da6a3ce929d0e0e4736";
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let token = oxact_security::draft::DraftKey::from_secret(SECRET).issue(now);
    let response = client
        .get(format!("{base}/en/sobre"))
        .header("traceparent", traceparent(draft))
        .header("cookie", format!("rr_draft={token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.text().await.unwrap(), "/en/sobre|en|1");

    let flush = tokio::task::spawn_blocking(move || {
        guard.flush();
        guard
    });
    let guard = flush.await.unwrap();
    let spans: Vec<Span> = spans.lock().unwrap().clone();

    let span = find(&spans, rewrite);
    assert_eq!(
        span.name, "GET /[lang]/sobre",
        "o nome com a rota depois do rewrite"
    );
    for (key, value) in [
        ("http.route", "/[lang]/sobre"),
        ("url.path", "/sobre"),
        ("oxact.i18n.outcome", "rewrite"),
        ("oxact.i18n.source", "default"),
        ("oxact.i18n.location", "/pt/sobre"),
        ("oxact.locale", "pt"),
    ] {
        assert_eq!(attr(span, key), Some(value), "rewrite: {key}");
    }
    assert_eq!(attr(span, "oxact.draft"), None);

    let span = find(&spans, redirect);
    for (key, value) in [
        ("http.response.status_code", "307"),
        ("oxact.i18n.outcome", "redirect"),
        ("oxact.i18n.source", "accept-language"),
        ("oxact.i18n.location", "/en"),
    ] {
        assert_eq!(attr(span, key), Some(value), "redirect: {key}");
    }

    let span = find(&spans, draft);
    for (key, value) in [
        ("oxact.draft", "true"),
        ("oxact.locale", "en"),
        ("oxact.i18n.outcome", "pass"),
        ("oxact.i18n.source", "path"),
    ] {
        assert_eq!(attr(span, key), Some(value), "draft: {key}");
    }
    // O preview não passa pelo ISR (nem pelo L2).
    assert_eq!(attr(span, "oxact.cache"), None);

    drop(guard);
    let _ = std::fs::remove_dir_all(dir);
}
