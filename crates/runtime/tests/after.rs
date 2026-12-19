//! `after(fn)`: roda depois que a resposta saiu, com prazo do Rust, no
//! contexto da requisição que o registrou.

use std::time::{Duration, Instant};

use oxact_runtime::{Limits, Output, PoolOptions, RenderInput, RenderPool, ServerSource};

const PRELUDE: &str = r#"
    const host = globalThis.__oxact_host;
    // Fora de uma requisição, after() recusa.
    let outside = "";
    try { host.after(() => {}); } catch (error) { outside = error.message; }
    const mark = (key) => host.cache.set(key, "1", 60, []);
    globalThis.__oxact_invoke_handler = async (id, name, payload) => {
      host.after(() => mark("invoke:" + name));
      host.reply(id, { ok: true });
      host.end(id);
    };
"#;

fn pool(body: &str, limits: Limits) -> RenderPool {
    let code = format!(
        r#"{PRELUDE}
        globalThis.__oxact_handler = async (id, input) => {{
          host.begin(id);
          try {{
            {body}
            host.end(id);
          }} catch (error) {{
            host.end(id, String(error?.message ?? error));
          }}
        }};
        "#
    );
    RenderPool::start(
        ServerSource::Bundle(code),
        PoolOptions {
            workers: 1,
            limits,
            ..Default::default()
        },
    )
    .expect("pool deve subir")
}

fn input(url: &str) -> RenderInput {
    RenderInput {
        url: url.to_owned(),
        ..Default::default()
    }
}

/// Espera a chave aparecer no cache compartilhado (o `after` a grava).
async fn wait_for(pool: &RenderPool, key: &str) -> bool {
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if pool.cache().get_data(key).is_some() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    false
}

async fn body(pool: &RenderPool, url: &str) -> String {
    let mut stream = pool.render(input(url)).await.expect("despacho");
    let mut out = Vec::new();
    while let Some(output) = stream.next().await {
        if let Output::Chunk(chunk) = output.expect("sem erro") {
            out.extend_from_slice(&chunk);
        }
    }
    String::from_utf8(out).expect("utf-8")
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_only_after_the_response_is_released() {
    let pool = pool(
        r#"host.after(() => mark("ran:" + input.url));
           await host.chunk(id, "ok");"#,
        Limits::default(),
    );
    let mut stream = pool.render(input("/a")).await.expect("despacho");
    // A renderização terminou, mas o lado HTTP ainda segura a resposta.
    while let Some(output) = stream.next().await {
        output.expect("sem erro");
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        pool.cache().get_data("ran:/a").is_none(),
        "after() rodou antes de a resposta sair"
    );
    drop(stream);
    assert!(wait_for(&pool, "ran:/a").await, "after() não rodou");
}

#[tokio::test(flavor = "multi_thread")]
async fn keeps_the_request_scope_across_awaits_timers_and_immediates() {
    let pool = pool(
        r#"await new Promise((resolve) => setTimeout(resolve, 5));
           host.after(() => mark("timer:" + input.url));
           await new Promise((resolve) => host.setImmediate(() => {
             host.after(async () => {
               await new Promise((r) => setTimeout(r, 5));
               mark("immediate:" + input.url);
             });
             resolve();
           }));
           await host.chunk(id, "ok");"#,
        Limits::default(),
    );
    // Duas requisições intercaladas: cada lote fica com a sua.
    let (a, b) = tokio::join!(body(&pool, "/x"), body(&pool, "/y"));
    assert_eq!((a.as_str(), b.as_str()), ("ok", "ok"));
    for key in ["timer:/x", "immediate:/x", "timer:/y", "immediate:/y"] {
        assert!(wait_for(&pool, key).await, "{key}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_do_not_break_the_batch_nor_the_isolate() {
    let pool = pool(
        r#"host.after(() => { throw new Error("falhou de propósito"); });
           host.after(Promise.reject(new Error("promise rejeitada")));
           host.after(() => mark("depois:" + input.url));
           await host.chunk(id, "ok");"#,
        Limits::default(),
    );
    assert_eq!(body(&pool, "/1").await, "ok");
    assert!(wait_for(&pool, "depois:/1").await);
    assert_eq!(body(&pool, "/2").await, "ok", "o isolate segue servindo");
    assert!(wait_for(&pool, "depois:/2").await);
}

#[tokio::test(flavor = "multi_thread")]
async fn over_budget_batches_are_dropped_and_nested_after_runs() {
    let pool = pool(
        r#"if (input.url === "/preso") {
             host.after(() => new Promise(() => {}));
           } else {
             host.after(() => host.after(() => mark("aninhado")));
           }
           await host.chunk(id, "ok");"#,
        Limits {
            after_timeout: Duration::from_millis(150),
            ..Limits::default()
        },
    );
    assert_eq!(body(&pool, "/preso").await, "ok");
    tokio::time::sleep(Duration::from_millis(300)).await;
    // O lote preso venceu; o isolate continua livre para o resto.
    assert_eq!(body(&pool, "/livre").await, "ok");
    assert!(wait_for(&pool, "aninhado").await, "after dentro de after");
}

#[tokio::test(flavor = "multi_thread")]
async fn works_in_invokes_and_refuses_outside_a_request() {
    let pool = pool(r#"await host.chunk(id, outside);"#, Limits::default());
    let reply = pool
        .invoke("oxact:action", serde_json::json!({}))
        .await
        .expect("invoke");
    assert_eq!(reply, serde_json::json!({ "ok": true }));
    assert!(wait_for(&pool, "invoke:oxact:action").await);
    assert_eq!(
        body(&pool, "/fora").await,
        "after() only works on the server, during a request"
    );
}
