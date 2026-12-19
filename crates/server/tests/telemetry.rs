//! OpenTelemetry de ponta a ponta: o servidor de verdade (`serve`, com um
//! `dist/` mínimo) exporta por OTLP/HTTP para um coletor fake neste processo.
//! Confere a árvore de spans (requisição → render → cache, fetch, after;
//! action → etapas do portão), os atributos semânticos e o `traceparent` de
//! entrada e de saída.
//!
//! Arquivo próprio: o subscriber global com OpenTelemetry só existe neste
//! processo de teste.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::HeaderMap;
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
    id: String,
    parent: String,
    kind: i32,
    status: i32,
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
                    id: hex(&span.span_id),
                    parent: hex(&span.parent_span_id),
                    kind: span.kind,
                    status: span.status.map_or(0, |s| s.code),
                    attrs,
                });
            }
        }
    }
    ""
}

async fn listen(router: axum::Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    addr
}

/// O serviço chamado pelo `fetch` da página: guarda o `traceparent` recebido.
async fn echo(State(seen): State<Arc<Mutex<Vec<String>>>>, headers: HeaderMap) -> &'static str {
    let value = headers
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    seen.lock().unwrap().push(value);
    "eco"
}

const BUNDLE: &str = r#"
  const host = globalThis.__oxact_host;
  globalThis.__oxact_handler = async (id, input) => {
    host.begin(id);
    try {
      // PPR (ADR-0017): o SSR inteiro ensina a rota; depois só os buracos.
      if (input.url.startsWith("/ppr")) {
        if (input.kind === "resume") {
          await host.chunk(id, '<div hidden id="S:0">buraco</div></body></html>');
        } else {
          host.head(id, 200, [["x-oxact-cache", "ppr;60;;"]]);
          await host.chunk(id, "<html>ssr</html>");
        }
        host.end(id);
        return;
      }
      // Uma página RSC que sai em HTML (Flight + HTML) marca o span.
      if (input.url.startsWith("/rscpage") && input.kind !== "flight") host.traceRender("rsc");
      await host.db.run("select 1 as x", [], "rows", null);
      host.cache.set("visitas", "1", 60, ["t"]);
      host.cache.get("visitas");
      const response = await fetch(globalThis.ECHO + "/eco?token=segredo");
      const text = await response.text();
      host.after(() => host.cache.set("after:" + input.url, "1", 60, []));
      await host.chunk(id, "<html>" + text + "</html>");
      host.end(id);
    } catch (error) {
      host.end(id, String(error?.stack ?? error));
    }
  };
  const vazio = { type: "object", additionalProperties: false };
  globalThis.__oxact_invoke_handler = async (id, name, payload) => {
    let result = null;
    if (name === "oxact:actions") {
      result = [{ id: "eco", policy: { type: "public" }, rateLimit: null, schema: vazio }];
    } else if (name === "oxact:manifest") {
      result = { routes: [
        { segments: [{ type: "static", value: "pagina" }], kind: "page" },
        { segments: [{ type: "static", value: "ppr" }], kind: "page" },
        // Fase 15: WebSocket num route handler.
        { segments: [{ type: "static", value: "ws" }], kind: "route", methods: ["OPTIONS"], websocket: {} },
      ] };
    } else if (name === "oxact:prerender") {
      result = { status: 200, headers: [], html: "<html><body><p>shell</p>", state: "{}", directive: "ppr;60;;" };
    } else if (name === "oxact:ws") {
      result = { ok: true, data: null };
    } else if (name === "oxact:cron-list") {
      result = [{ name: "tique", schedule: "* * * * * *" }];
    } else if (name === "oxact:cron") {
      result = { ok: true };
    } else if (name === "oxact:action") {
      result = { ok: true, data: "feito" };
    }
    host.reply(id, result);
    host.end(id);
  };
"#;

fn dist(echo: SocketAddr) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("oxact-otel-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("server")).unwrap();
    std::fs::create_dir_all(dir.join("client/.vite")).unwrap();
    std::fs::create_dir_all(dir.join("client/assets")).unwrap();
    let bundle = format!("globalThis.ECHO = \"http://{echo}\";\n{BUNDLE}");
    std::fs::write(dir.join("server/entry.js"), bundle).unwrap();
    std::fs::write(dir.join("client/assets/app.js"), "1").unwrap();
    std::fs::write(
        dir.join("client/.vite/manifest.json"),
        r#"{"app":{"file":"assets/app.js","isEntry":true}}"#,
    )
    .unwrap();
    dir
}

/// O span `name` do trace `trace` (a sondagem de prontidão também renderiza).
fn find<'a>(spans: &'a [Span], trace: &str, name: &str) -> &'a Span {
    spans
        .iter()
        .find(|s| s.name == name && (trace.is_empty() || s.trace == trace))
        .unwrap_or_else(|| {
            let names: Vec<&str> = spans.iter().map(|s| s.name.as_str()).collect();
            panic!("span {name:?} não exportado; vieram {names:?}")
        })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spans_cover_request_render_cache_fetch_after_and_action() {
    let spans: Spans = Arc::default();
    let collector = listen(
        axum::Router::new()
            .route("/v1/traces", axum::routing::post(collect))
            .with_state(Arc::clone(&spans)),
    )
    .await;
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let echo_addr = listen(
        axum::Router::new()
            .route("/eco", axum::routing::get(echo))
            .with_state(Arc::clone(&seen)),
    )
    .await;

    let guard = oxact_telemetry::init(
        &oxact_telemetry::Settings {
            endpoint: Some(format!("http://{collector}")),
            service_name: Some("teste".into()),
            ..Default::default()
        },
        vec![],
    );
    assert!(guard.is_enabled() && oxact_telemetry::enabled());

    let addr: SocketAddr = "127.0.0.1:3541".parse().unwrap();
    let dir = dist(echo_addr);
    tokio::spawn(oxact_server::serve(ServerConfig {
        source: AppSource::Dist(dir.clone()),
        addr,
        workers: 1,
        allow_net: vec![echo_addr.to_string()],
        security: SecurityConfig {
            secret: None,
            secure_cookies: false,
            ..SecurityConfig::default()
        },
        database_url: Some("sqlite::memory:".into()),
        http_on_isolates: false,
        http: HttpOptions::default(),
        http_explicit: ExplicitHttp::default(),
        cache: CacheOptions::default(),
        cron: oxact_server::CronOptions {
            enabled: true,
            lock_dir: None,
        },
        // Sem instância no ar: o span do handoff sai como `fresh`.
        handoff: Some(oxact_server::HandoffOptions {
            socket: dir.join("handoff.sock"),
            take_over: true,
        }),
    }));
    let client = reqwest::Client::new();
    let base = format!("http://{addr}");
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if client.get(format!("{base}/x.txt")).send().await.is_ok() {
            break;
        }
        assert!(Instant::now() < deadline, "servidor não subiu");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let incoming_trace = "4bf92f3577b34da6a3ce929d0e0e4736";
    let incoming_span = "00f067aa0ba902b7";
    let page = client
        .get(format!("{base}/pagina"))
        .header(
            "traceparent",
            format!("00-{incoming_trace}-{incoming_span}-01"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 200);
    assert_eq!(page.text().await.unwrap(), "<html>eco</html>");
    let action = client
        .post(format!("{base}/_oxact/action/eco"))
        .header("x-oxact-action", "1")
        .header("sec-fetch-site", "same-origin")
        .header("content-type", "application/json")
        .body(r#"{"input":{}}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(action.status(), 200);
    // Modo RSC: o Flight da navegação e uma página em Flight + HTML.
    let flight_trace = "5bf92f3577b34da6a3ce929d0e0e4736";
    let rsc_trace = "6bf92f3577b34da6a3ce929d0e0e4736";
    let flight = client
        .get(format!("{base}/_oxact/rsc/pagina"))
        .header("x-oxact-rsc", "1")
        .header(
            "traceparent",
            format!("00-{flight_trace}-{incoming_span}-01"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(flight.status(), 200);
    assert!(
        flight.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/x-component")
    );
    flight.bytes().await.unwrap();
    let rsc_page = client
        .get(format!("{base}/rscpage"))
        .header("traceparent", format!("00-{rsc_trace}-{incoming_span}-01"))
        .send()
        .await
        .unwrap();
    assert_eq!(rsc_page.status(), 200);
    rsc_page.bytes().await.unwrap();
    // WebSocket: upgrade, open, uma mensagem e o close.
    let ws_trace = "7bf92f3577b34da6a3ce929d0e0e4736";
    let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let request = axum::http::Request::builder()
        .uri(format!("ws://{addr}/ws"))
        .header("host", addr.to_string())
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .header("traceparent", format!("00-{ws_trace}-{incoming_span}-01"))
        .body(())
        .unwrap();
    let (mut socket, response) = tokio_tungstenite::client_async(request, stream)
        .await
        .unwrap();
    assert_eq!(response.status(), 101);
    {
        use futures::SinkExt as _;
        socket
            .send(tokio_tungstenite::tungstenite::Message::Text("oi".into()))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        socket.close(None).await.unwrap();
    }
    // PPR: o SSR (MISS) e, com o shell pronto, o shell do cache e o resume.
    let ppr_trace = "8bf92f3577b34da6a3ce929d0e0e4736";
    client
        .get(format!("{base}/ppr"))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let response = client
            .get(format!("{base}/ppr"))
            .header("traceparent", format!("00-{ppr_trace}-{incoming_span}-01"))
            .send()
            .await
            .unwrap();
        let resumed = response.headers().get("x-oxact-ppr").is_some();
        let body = response.text().await.unwrap();
        if resumed {
            assert!(body.ends_with("buraco</div></body></html>"), "{body}");
            break;
        }
        assert!(Instant::now() < deadline, "o shell do PPR não ficou pronto");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // O after() roda depois da resposta; o cron roda a cada segundo.
    tokio::time::sleep(Duration::from_millis(1500)).await;

    let flush = tokio::task::spawn_blocking(move || {
        guard.flush();
        guard
    });
    let guard = flush.await.unwrap();
    let spans: Vec<Span> = spans.lock().unwrap().clone();

    // Requisição: filha do traceparent recebido, com os atributos padrão.
    let request = find(&spans, incoming_trace, "GET /pagina");
    assert_eq!(request.trace, incoming_trace);
    assert_eq!(request.parent, incoming_span);
    assert_eq!(request.kind, 2, "SpanKind::Server");
    for (key, value) in [
        ("http.request.method", "GET"),
        ("http.route", "/pagina"),
        ("url.path", "/pagina"),
        ("http.response.status_code", "200"),
        ("client.address", "127.0.0.1"),
        ("oxact.cache", "MISS"),
    ] {
        assert_eq!(
            request.attrs.get(key).map(String::as_str),
            Some(value),
            "{key}"
        );
    }
    assert!(request.attrs.contains_key("oxact.ssr.first_byte_ms"));

    // Render no isolate, filho da requisição; cache e fetch, filhos do render.
    let render = find(&spans, incoming_trace, "render");
    assert_eq!(
        (render.trace.as_str(), render.parent.as_str()),
        (incoming_trace, request.id.as_str())
    );
    let db = find(&spans, incoming_trace, "SELECT sqlite");
    assert_eq!(db.parent, render.id);
    assert_eq!(db.kind, 3, "SpanKind::Client");
    assert_eq!(
        db.attrs.get("db.system.name").map(String::as_str),
        Some("sqlite")
    );
    assert_eq!(
        db.attrs.get("db.query.text").map(String::as_str),
        Some("select 1 as x")
    );
    let set = find(&spans, incoming_trace, "cache.set");
    let get = find(&spans, incoming_trace, "cache.get");
    assert_eq!(set.parent, render.id);
    assert_eq!(
        get.attrs.get("oxact.cache.hit").map(String::as_str),
        Some("true")
    );
    let fetch = find(&spans, incoming_trace, "GET");
    assert_eq!(fetch.parent, render.id);
    assert_eq!(fetch.kind, 3, "SpanKind::Client");
    assert_eq!(
        fetch
            .attrs
            .get("http.response.status_code")
            .map(String::as_str),
        Some("200")
    );
    let url = fetch.attrs.get("url.full").unwrap();
    assert!(
        url.ends_with("/eco") && !url.contains("segredo"),
        "sem a query: {url}"
    );
    // O serviço chamado recebeu o traceparent do span do fetch.
    let downstream = seen.lock().unwrap().clone();
    let expected = format!("00-{incoming_trace}-{}-01", fetch.id);
    assert!(downstream.contains(&expected), "{downstream:?}");

    // after(): mesmo trace, filho do render, depois da resposta.
    let after = find(&spans, incoming_trace, "after");
    assert_eq!(
        (after.trace.as_str(), after.parent.as_str()),
        (incoming_trace, render.id.as_str())
    );

    // Action: um span por etapa do portão de segurança, depois o JS.
    let action = find(&spans, "", "action eco");
    let gates: Vec<&str> = spans
        .iter()
        .filter(|s| s.parent == action.id && s.name.starts_with("security."))
        .map(|s| s.name.as_str())
        .collect();
    for gate in [
        "security.payload",
        "security.csrf",
        "security.content_type",
        "security.action",
        "security.policy",
        "security.rate_limit",
        "security.json",
        "security.schema",
    ] {
        assert!(gates.contains(&gate), "{gate} em {gates:?}");
    }
    let js = find(&spans, "", "js action eco");
    assert_eq!(js.parent, action.id);
    let post = find(&spans, "", "POST");
    assert_eq!(action.parent, post.id);
    assert_eq!(post.status, 0, "sem erro");

    // Flight: a rota da página no span da requisição, o span do endpoint e o
    // render do Flight; o after() da página também roda.
    let request = find(&spans, flight_trace, "GET /_oxact/rsc/pagina");
    assert_eq!(
        request.attrs.get("http.route").map(String::as_str),
        Some("/_oxact/rsc/pagina")
    );
    let endpoint = find(&spans, flight_trace, "rsc /pagina");
    assert_eq!(endpoint.parent, request.id);
    let render = find(&spans, flight_trace, "render flight");
    assert_eq!(render.parent, endpoint.id);
    assert_eq!(
        render.attrs.get("oxact.render.kind").map(String::as_str),
        Some("flight")
    );
    assert_eq!(find(&spans, flight_trace, "after").parent, render.id);
    // Página RSC em HTML: o JS marca o render como `rsc` (Flight + HTML).
    let render = find(&spans, rsc_trace, "render rsc");
    assert_eq!(
        render.attrs.get("oxact.render.kind").map(String::as_str),
        Some("rsc")
    );

    // WebSocket: o upgrade é filho da requisição; os eventos são raízes, cada
    // um com o invoke no isolate embaixo.
    let upgrade_request = find(&spans, ws_trace, "GET /ws");
    let upgrade = find(&spans, ws_trace, "ws.upgrade ws");
    assert_eq!(upgrade.parent, upgrade_request.id);
    assert_eq!(
        upgrade.attrs.get("oxact.outcome").map(String::as_str),
        Some("accepted")
    );
    for name in ["ws.open /ws", "ws.message /ws", "ws.close /ws"] {
        let event = find(&spans, "", name);
        assert_eq!(event.parent, "", "{name} é raiz");
        assert_eq!(
            event.attrs.get("oxact.outcome").map(String::as_str),
            Some("ok")
        );
        assert!(
            spans
                .iter()
                .any(|s| s.parent == event.id && s.name == "js oxact:ws"),
            "{name} sem o invoke"
        );
    }
    // Cron: uma execução por span, com o invoke embaixo.
    let cron = find(&spans, "", "cron tique");
    assert_eq!(
        cron.attrs.get("oxact.outcome").map(String::as_str),
        Some("ok")
    );
    assert!(
        spans
            .iter()
            .any(|s| s.parent == cron.id && s.name == "js oxact:cron")
    );
    // Handoff: ninguém no ar, sobe do zero.
    let handoff = find(&spans, "", &format!("handoff.take_over {addr}"));
    assert_eq!(
        handoff.attrs.get("oxact.outcome").map(String::as_str),
        Some("fresh")
    );

    // PPR: `ppr shell` (de onde veio o shell) e `ppr resume` (os buracos, até
    // o último pedaço), filhos da requisição que o shell atendeu.
    let shells: Vec<&Span> = spans
        .iter()
        .filter(|s| s.name == "ppr shell" && s.trace == ppr_trace)
        .collect();
    assert!(
        shells
            .iter()
            .any(|s| s.attrs.get("oxact.outcome").map(String::as_str) == Some("HIT")),
        "{shells:?}"
    );
    let resume = spans
        .iter()
        .filter(|s| s.name == "ppr resume" && s.trace == ppr_trace)
        .find(|s| s.attrs.get("oxact.outcome").map(String::as_str) == Some("ok"))
        .expect("span ppr resume");
    let hit = shells
        .iter()
        .find(|s| s.attrs.get("oxact.outcome").map(String::as_str) == Some("HIT"))
        .unwrap();
    assert_eq!(
        resume.parent, hit.parent,
        "shell e resume na mesma requisição"
    );

    drop(guard);
    let _ = std::fs::remove_dir_all(dir);
}
