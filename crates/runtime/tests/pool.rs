//! Garantias de robustez do pool de isolates, com bundles JS mínimos (sem
//! React) que usam a mesma ponte `__oxact_host` do framework.

use std::time::{Duration, Instant};

use oxact_runtime::{
    Limits, Output, PoolOptions, RenderInput, RenderPool, RenderStream, ResponseHead, ServerSource,
};

fn input(url: &str) -> RenderInput {
    RenderInput {
        url: url.to_owned(),
        bootstrap_modules: vec![],
        session: None,
        ..Default::default()
    }
}

/// Monta um bundle cujo handler executa `body` com `id`, `input`, `host` e
/// `signal` em escopo.
fn bundle(body: &str) -> String {
    format!(
        r#"
        const host = globalThis.__oxact_host;
        const encoder = new TextEncoder();
        globalThis.__oxact_handler = async (id, input, requestBody) => {{
          const signal = host.begin(id);
          const send = (text) => host.chunk(id, encoder.encode(text));
          try {{
            {body}
            host.end(id);
          }} catch (error) {{
            host.end(id, String(error?.message ?? error));
          }}
        }};
        "#
    )
}

fn pool(body: &str, workers: usize, limits: Limits) -> RenderPool {
    pool_with_net(body, workers, limits, vec![])
}

fn pool_with_net(body: &str, workers: usize, limits: Limits, allow_net: Vec<String>) -> RenderPool {
    RenderPool::start(
        ServerSource::Bundle(bundle(body)),
        PoolOptions {
            workers,
            limits,
            allow_net,
            database: None,
            cache: None,
        },
    )
    .expect("pool deve subir")
}

async fn collect(mut stream: RenderStream) -> Result<String, String> {
    let mut out = Vec::new();
    while let Some(output) = stream.next().await {
        if let Output::Chunk(chunk) = output.map_err(|e| e.0)? {
            out.extend_from_slice(&chunk);
        }
    }
    Ok(String::from_utf8(out).expect("utf-8"))
}

async fn next_chunk(stream: &mut RenderStream) -> bytes::Bytes {
    loop {
        match stream.next().await.expect("saída").expect("sem erro") {
            Output::Chunk(chunk) => return chunk,
            Output::Head(_) => {}
        }
    }
}

async fn render(pool: &RenderPool, url: &str) -> Result<String, String> {
    collect(pool.render(input(url)).await.expect("despacho")).await
}

#[tokio::test(flavor = "multi_thread")]
async fn streams_chunks_in_order() {
    let pool = pool(
        r#"
        await send("<p>");
        await new Promise((r) => setTimeout(r, 5));
        await send(input.url);
        await send("</p>");
        "#,
        1,
        Limits::default(),
    );
    assert_eq!(render(&pool, "/ola").await.unwrap(), "<p>/ola</p>");
}

#[tokio::test(flavor = "multi_thread")]
async fn handler_error_is_reported() {
    let pool = pool(r#"throw new Error("quebrou");"#, 1, Limits::default());
    let error = render(&pool, "/").await.unwrap_err();
    assert!(error.contains("quebrou"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn render_timeout_ends_the_response() {
    let limits = Limits {
        render_timeout: Duration::from_millis(200),
        ..Limits::default()
    };
    let pool = pool(
        r#"await new Promise((resolve) => setTimeout(resolve, 10_000));"#,
        1,
        limits,
    );
    let started = Instant::now();
    let error = render(&pool, "/").await.unwrap_err();
    assert!(error.contains("tempo"), "{error}");
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test(flavor = "multi_thread")]
async fn stalled_render_fails_without_waiting_for_the_timeout() {
    // Nada pendente no isolate (nem timer, nem op): a promise nunca resolve.
    let pool = pool(r#"await new Promise(() => {});"#, 1, Limits::default());
    let started = Instant::now();
    let error = render(&pool, "/").await.unwrap_err();
    assert!(error.contains("parou"), "{error}");
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[tokio::test(flavor = "multi_thread")]
async fn timed_out_render_is_aborted_in_js() {
    let limits = Limits {
        render_timeout: Duration::from_millis(100),
        ..Limits::default()
    };
    let pool = pool(
        r#"
        if (input.url === "/lento") {
          await new Promise((resolve) => { const slow = setTimeout(resolve, 10_000); signal.addEventListener("abort", () => { clearTimeout(slow); resolve(); }); });
          globalThis.abortedReason = signal.reason?.name;
          return;
        }
        await send(String(globalThis.abortedReason));
        "#,
        1,
        limits,
    );
    assert!(render(&pool, "/lento").await.is_err());
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(render(&pool, "/").await.unwrap(), "TimeoutError");
}

#[tokio::test(flavor = "multi_thread")]
async fn client_disconnect_aborts_render() {
    let pool = pool(
        r#"
        if (input.url === "/longo") {
          await send("inicio");
          await new Promise((resolve) => { const slow = setTimeout(resolve, 10_000); signal.addEventListener("abort", () => { clearTimeout(slow); resolve(); }); });
          globalThis.abortedReason = signal.reason?.name;
          return;
        }
        await send(String(globalThis.abortedReason));
        "#,
        1,
        Limits::default(),
    );
    let mut stream = pool.render(input("/longo")).await.unwrap();
    assert_eq!(&next_chunk(&mut stream).await[..], b"inicio");
    drop(stream); // cliente desconectou
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(render(&pool, "/").await.unwrap(), "AbortError");
}

#[tokio::test(flavor = "multi_thread")]
async fn slow_client_applies_backpressure() {
    let limits = Limits {
        stream_buffer: 2,
        ..Limits::default()
    };
    let pool = pool(
        r#"
        let waited = 0;
        for (let i = 0; i < 50; i++) {
          const result = send("x");
          if (result instanceof Promise) { waited++; await result; }
        }
        await send(`|${waited}`);
        "#,
        1,
        limits,
    );
    let mut stream = pool.render(input("/")).await.unwrap();
    let mut out = Vec::new();
    while let Some(output) = stream.next().await {
        tokio::time::sleep(Duration::from_millis(2)).await; // cliente lento
        if let Output::Chunk(chunk) = output.unwrap() {
            out.extend_from_slice(&chunk);
        }
    }
    let text = String::from_utf8(out).unwrap();
    let waited: usize = text.rsplit('|').next().unwrap().parse().unwrap();
    assert!(text.starts_with(&"x".repeat(50)));
    assert!(waited > 0, "o JS deveria ter esperado o cliente: {text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn cpu_watchdog_interrupts_and_isolate_recovers() {
    let limits = Limits {
        cpu_time: Duration::from_millis(200),
        ..Limits::default()
    };
    let pool = pool(
        r#"
        if (input.url === "/loop") { for (;;) {} }
        await send("ok");
        "#,
        1,
        limits,
    );
    let started = Instant::now();
    assert!(render(&pool, "/loop").await.is_err());
    assert!(started.elapsed() < Duration::from_secs(3));
    assert_eq!(render(&pool, "/").await.unwrap(), "ok");
}

#[tokio::test(flavor = "multi_thread")]
async fn heap_limit_interrupts_and_isolate_recovers() {
    let limits = Limits {
        max_heap_bytes: 64 * 1024 * 1024,
        ..Limits::default()
    };
    let pool = pool(
        r#"
        if (input.url === "/memoria") {
          const hoard = [];
          for (;;) hoard.push(new Array(100_000).fill(Math.random()));
        }
        await send("ok");
        "#,
        1,
        limits,
    );
    assert!(render(&pool, "/memoria").await.is_err());
    assert_eq!(render(&pool, "/").await.unwrap(), "ok");
}

#[tokio::test(flavor = "multi_thread")]
async fn unhandled_rejection_does_not_fail_other_renders() {
    let pool = pool(
        r#"
        if (input.url === "/esquecida") Promise.reject(new Error("ninguém trata"));
        await new Promise((r) => setTimeout(r, 20));
        await send("ok");
        "#,
        1,
        Limits::default(),
    );
    let (a, b) = tokio::join!(render(&pool, "/esquecida"), render(&pool, "/"));
    assert_eq!(a.unwrap(), "ok");
    assert_eq!(b.unwrap(), "ok");
}

#[tokio::test(flavor = "multi_thread")]
async fn dispatch_prefers_the_least_loaded_isolate() {
    let pool = pool(
        r#"
        globalThis.isolateId ??= Math.random().toString(36).slice(2);
        if (input.url === "/lento") await new Promise((r) => setTimeout(r, 300));
        await send(globalThis.isolateId);
        "#,
        2,
        Limits::default(),
    );
    let slow = pool.render(input("/lento")).await.unwrap();
    let fast = render(&pool, "/").await.unwrap();
    let slow = collect(slow).await.unwrap();
    assert_ne!(
        slow, fast,
        "a segunda renderização deveria ir para o outro isolate"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn fetch_is_denied_by_default() {
    let pool = pool(
        r#"
        try { await fetch("https://example.com/"); await send("vazou"); }
        catch (error) { await send(error.message); }
        "#,
        1,
        Limits::default(),
    );
    let text = render(&pool, "/").await.unwrap();
    assert!(text.contains("allowlist"), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn fetch_reaches_allowed_host_only() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/dados",
            axum::routing::get(|| async { ([("x-teste", "1")], "resposta do servidor") }),
        );
        axum::serve(listener, app).await.unwrap();
    });

    let pool = pool_with_net(
        &format!(
            r#"
            const response = await fetch("http://{addr}/dados");
            await send(`${{response.status}} ${{response.headers.get("x-teste")}} ${{await response.text()}}`);
            try {{ await fetch("http://127.0.0.2:8080/"); }} catch (error) {{ await send(" | " + error.message); }}
            "#
        ),
        1,
        Limits::default(),
        vec![addr.to_string()],
    );
    let text = render(&pool, "/").await.unwrap();
    assert!(text.starts_with("200 1 resposta do servidor | "), "{text}");
    assert!(text.contains("allowlist"), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn web_crypto_and_fetch_classes_work() {
    let pool = pool(
        r#"
        const bytes = new TextEncoder().encode("oxact");
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
        const random = crypto.getRandomValues(new Uint8Array(16)).some((b) => b !== 0);
        const uuid = crypto.randomUUID().length === 36;
        const response = new Response(JSON.stringify({ ok: true }), { headers: new Headers({ "content-type": "application/json" }) });
        const json = await response.json();
        const request = new Request("https://exemplo.com/x", { method: "POST", body: "a" });
        await send([hex, random, uuid, json.ok, request.method, await request.text()].join(","));
        "#,
        1,
        Limits::default(),
    );
    let text = render(&pool, "/").await.unwrap();
    // sha256("oxact")
    let expected = {
        use std::fmt::Write;
        let digest = <sha2::Sha256 as sha2::Digest>::digest(b"oxact");
        digest.iter().fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
    };
    assert_eq!(text, format!("{expected},true,true,true,POST,a"));
}

#[tokio::test(flavor = "multi_thread")]
async fn head_sets_status_and_allowed_headers_only() {
    let pool = pool(
        r#"
        if (input.url === "/proibido") {
          try { host.head(id, 200, [["set-cookie", "a=1"]]); }
          catch (error) { await send(error.message); }
        } else {
          host.head(id, 404, [["Cache-Control", "no-store"]]);
          await send("nao achei");
        }
        "#,
        1,
        Limits::default(),
    );
    let mut stream = pool.render(input("/")).await.unwrap();
    match stream.next().await.unwrap().unwrap() {
        Output::Head(head) => assert_eq!(
            head,
            ResponseHead {
                status: 404,
                headers: vec![("cache-control".into(), "no-store".into())],
            }
        ),
        other => panic!("esperava head, veio {other:?}"),
    }
    assert_eq!(collect(stream).await.unwrap(), "nao achei");
    let text = render(&pool, "/proibido").await.unwrap();
    assert!(text.contains("não permitido"), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn invoke_returns_json_and_password_ops_run_in_rust() {
    let code = format!(
        "{}\n{}",
        bundle(""),
        r#"
        globalThis.__oxact_invoke_handler = async (id, name, payload) => {
          const hash = await host.passwords.hash(payload.senha);
          const ok = await host.passwords.verify(payload.senha, hash);
          const bad = await host.passwords.verify("errada", hash);
          host.reply(id, { name, ok, bad, argon2: hash.startsWith("$argon2id$") });
          host.end(id);
        };
        "#
    );
    let pool = RenderPool::start(
        ServerSource::Bundle(code),
        PoolOptions {
            workers: 1,
            ..PoolOptions::default()
        },
    )
    .unwrap();
    let value = pool
        .invoke("teste", serde_json::json!({ "senha": "s3gr3d0" }))
        .await
        .unwrap();
    assert_eq!(
        value,
        serde_json::json!({ "name": "teste", "ok": true, "bad": false, "argon2": true })
    );
}

async fn db_roundtrip(url: &str) -> serde_json::Value {
    let database = std::sync::Arc::new(oxact_db::Database::connect(url, 4).await.unwrap());
    let code = format!(
        "{}\n{}",
        bundle(""),
        r#"
        globalThis.__oxact_invoke_handler = async (id, name, payload) => {
          const db = host.db;
          const p = db.dialect() === "postgresql" ? (i) => `$${i}` : () => "?";
          await db.run("drop table if exists rr_js", [], "execute");
          await db.run("create table rr_js (n integer, nome text)", [], "execute");
          await db.run(`insert into rr_js values (${p(1)}, ${p(2)})`, [1, "um"], "execute");
          const tx = await db.begin();
          await db.run(`insert into rr_js values (${p(1)}, ${p(2)})`, [2, "dois"], "execute", tx);
          await db.finish(tx, false);
          const out = await db.run(`select n, nome from rr_js where n > ${p(1)}`, [0], "rows");
          host.reply(id, { dialect: db.dialect(), columns: out.columns, rows: out.rows });
          host.end(id);
        };
        "#
    );
    let pool = tokio::task::spawn_blocking(move || {
        RenderPool::start(
            ServerSource::Bundle(code),
            PoolOptions {
                workers: 1,
                database: Some(database),
                ..PoolOptions::default()
            },
        )
    })
    .await
    .unwrap()
    .unwrap();
    pool.invoke("db", serde_json::Value::Null).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn js_reaches_the_database_through_rust() {
    let dir = std::env::temp_dir().join(format!("rr-db-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let url = format!("sqlite:{}", dir.join("t.db").display());
    let value = db_roundtrip(&url).await;
    assert_eq!(
        value,
        serde_json::json!({ "dialect": "sqlite", "columns": ["n", "nome"], "rows": [[1, "um"]] })
    );
    if let Ok(pg) = std::env::var("OXACT_TEST_POSTGRES") {
        let value = db_roundtrip(&pg).await;
        assert_eq!(value["dialect"], "postgresql");
        assert_eq!(value["rows"], serde_json::json!([[1, "um"]]));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn application_code_cannot_reach_deno_internals() {
    let pool = pool(
        r#"await send(`${typeof globalThis.Deno}/${typeof globalThis.__bootstrap}`);"#,
        1,
        Limits::default(),
    );
    assert_eq!(render(&pool, "/").await.unwrap(), "undefined/undefined");
}

#[tokio::test(flavor = "multi_thread")]
async fn set_immediate_runs_after_microtasks_in_order() {
    // O renderizador de streams do React agenda trabalho com o setImmediate da ponte.
    let pool = pool(
        r#"
        const { setImmediate, clearImmediate } = host;
        const order = [];
        await new Promise((resolve) => {
          setImmediate((x) => order.push(`a${x}`), 1);
          const cancelled = setImmediate(() => order.push("cancelado"));
          setImmediate(() => order.push("b"));
          clearImmediate(cancelled);
          queueMicrotask(() => order.push("micro"));
          setImmediate(() => {
            // Agendado de dentro de um immediate: roda na próxima rodada.
            setImmediate(() => {
              order.push("c");
              resolve();
            });
          });
          order.push("sync");
        });
        await send(order.join(","));
        "#,
        1,
        Limits::default(),
    );
    assert_eq!(render(&pool, "/").await.unwrap(), "sync,micro,a1,b,c");
}

#[tokio::test(flavor = "multi_thread")]
async fn set_immediate_does_not_wait_for_a_timer() {
    // Cada rodada do React passa por um setImmediate: se ele virasse um timer
    // de 0 ms, cada renderização esperaria ~1 ms de relógio por rodada.
    let pool = pool(
        r#"
        for (let i = 0; i < 100; i++) await new Promise((resolve) => host.setImmediate(resolve));
        await send("ok");
        "#,
        1,
        Limits::default(),
    );
    render(&pool, "/").await.unwrap(); // aquece
    let started = Instant::now();
    assert_eq!(render(&pool, "/").await.unwrap(), "ok");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(50),
        "100 immediates em {elapsed:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn node_globals_are_not_exposed() {
    // setImmediate só existe na ponte do runtime (ADR-0007): bibliotecas usam
    // esses globais para detectar Node.
    let pool = pool(
        r#"await send([typeof setImmediate, typeof Buffer, typeof process].join(","));"#,
        1,
        Limits::default(),
    );
    assert_eq!(
        render(&pool, "/").await.unwrap(),
        "undefined,undefined,undefined"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn json_inputs_keep_numbers() {
    // Com o workspace inteiro (o Rolldown liga o `arbitrary_precision` do
    // serde_json), números de sessão e de payload precisam chegar como número.
    let pool = pool(
        r#"await send(`${typeof input.session.data.n}:${input.session.data.n + 1}`);"#,
        1,
        Limits::default(),
    );
    let stream = pool
        .render(RenderInput {
            url: "/".into(),
            bootstrap_modules: vec![],
            session: Some(serde_json::json!({ "user": "a", "data": { "n": 41 } })),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(collect(stream).await.unwrap(), "number:42");
}

#[tokio::test(flavor = "multi_thread")]
async fn lazy_intl_objects_behave_like_real_ones() {
    // Durante o snapshot os construtores Intl devolvem objetos preguiçosos
    // (o snapshot não serializa ICU). Eles precisam se comportar como os reais.
    let pool = pool(
        r#"
        globalThis.__oxact_lazy_intl(true);
        const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
        const data = new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", dateStyle: "short" });
        let erro = "";
        try {
          new Intl.NumberFormat("pt-BR", { style: "currency" });
        } catch (error) {
          erro = error.constructor.name;
        }
        globalThis.__oxact_lazy_intl(false);
        const { format } = brl;
        await send([
          format(1234.5),
          brl.formatToParts(1)[0].type,
          brl.resolvedOptions().currency,
          brl instanceof Intl.NumberFormat,
          data.format(new Date(0)),
          erro,
          Intl.NumberFormat.supportedLocalesOf(["pt-BR"]).join(),
        ].join("|"));
        "#,
        1,
        Limits::default(),
    );
    assert_eq!(
        render(&pool, "/").await.unwrap(),
        "R$\u{a0}1.234,50|currency|BRL|true|01/01/1970|TypeError|pt-BR"
    );
}

/// Route handler: método, headers e corpo chegam ao JS; status e headers
/// livres saem por `respond`, com os cookies num header interno.
#[tokio::test(flavor = "multi_thread")]
async fn route_handler_gets_body_and_sets_headers() {
    let pool = pool(
        r#"
        const text = new TextDecoder().decode(requestBody);
        host.respond(id, 201, [["Content-Type", "text/plain"], ["x-eco", input.method]], '[{"name":"a","value":"1"}]');
        await send(text + "|" + input.headers);
        "#,
        1,
        Limits::default(),
    );
    let mut stream = pool
        .render(RenderInput {
            url: "/api".into(),
            method: Some("POST".into()),
            headers: "x-a\n1".into(),
            body: Some(bytes::Bytes::from_static("olá".as_bytes())),
            ..Default::default()
        })
        .await
        .unwrap();
    let Some(Ok(Output::Head(head))) = stream.next().await else {
        panic!("esperava o head");
    };
    assert_eq!(head.status, 201);
    assert_eq!(
        head.headers,
        vec![
            ("content-type".to_owned(), "text/plain".to_owned()),
            ("x-eco".to_owned(), "POST".to_owned()),
            (
                oxact_runtime::COOKIES_HEADER.to_owned(),
                r#"[{"name":"a","value":"1"}]"#.to_owned()
            ),
        ]
    );
    assert_eq!(collect(stream).await.unwrap(), "olá|x-a\n1");
}

#[tokio::test(flavor = "multi_thread")]
async fn route_handler_cannot_set_transport_or_cookie_headers() {
    for header in [
        "set-cookie",
        "content-length",
        "transfer-encoding",
        "x-oxact-cache",
        "nome inválido",
    ] {
        let pool = pool(
            &format!(r#"host.respond(id, 200, [["{header}", "x"]], "");"#),
            1,
            Limits::default(),
        );
        let error = render(&pool, "/").await.unwrap_err();
        assert!(error.contains("header"), "{header}: {error}");
    }
}

/// `maxDuration` de um route handler troca o tempo máximo da renderização.
#[tokio::test(flavor = "multi_thread")]
async fn per_render_timeout_overrides_the_limit() {
    let pool = pool(
        r#"await new Promise((resolve) => setTimeout(resolve, 10_000));"#,
        1,
        Limits::default(),
    );
    let started = Instant::now();
    let stream = pool
        .render(RenderInput {
            url: "/".into(),
            timeout: Some(Duration::from_millis(150)),
            ..Default::default()
        })
        .await
        .unwrap();
    let error = collect(stream).await.unwrap_err();
    assert!(error.contains("tempo"), "{error}");
    assert!(started.elapsed() < Duration::from_secs(2));
}
