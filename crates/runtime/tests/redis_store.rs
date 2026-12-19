//! `CacheStore` no Redis: duas "réplicas" (dois caches com o mesmo Redis)
//! dividem dados e páginas, e as invalidações chegam à outra por pub/sub.
//!
//! Precisa de um Redis: `OXACT_TEST_REDIS_URL=redis://127.0.0.1:6379`
//! (sem a variável, os testes só avisam e passam). No CI, um container.
#![cfg(feature = "redis")]

use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use oxact_runtime::cache::{Cache, CachedPage};
use oxact_runtime::store::redis::RedisStore;

fn url() -> Option<String> {
    let url = std::env::var("OXACT_TEST_REDIS_URL").ok();
    if url.is_none() {
        eprintln!("OXACT_TEST_REDIS_URL ausente: teste do Redis pulado");
    }
    url
}

async fn replica(url: &str, prefix: &str) -> Arc<Cache> {
    oxact_runtime::install_crypto_provider();
    let store = RedisStore::connect(url, Some(prefix)).await.expect("redis");
    Cache::tiered(1 << 20, Arc::new(store), "b1").await
}

fn page(body: &'static str) -> CachedPage {
    CachedPage {
        status: 200,
        headers: vec![("cache-control".into(), "s-maxage=60".into())],
        body: Bytes::from_static(body.as_bytes()),
        brotli: Some(Bytes::from_static(b"br")),
        gzip: None,
        etag: "\"e\"".into(),
        created: Instant::now(),
        revalidate: Duration::from_secs(60),
        query: vec!["p".into()],
    }
}

/// Espera `check` valer e devolve quanto demorou (a propagação).
async fn until(mut check: impl FnMut() -> bool) -> Duration {
    let start = Instant::now();
    while !check() {
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "não propagou em 3 s"
        );
        tokio::time::sleep(Duration::from_micros(200)).await;
    }
    start.elapsed()
}

#[tokio::test(flavor = "multi_thread")]
async fn replicas_share_data_pages_and_invalidations() {
    let Some(url) = url() else { return };
    let prefix = format!("rr-test-{}", std::process::id());
    let a = replica(&url, &prefix).await;
    let b = replica(&url, &prefix).await;

    // Dado gravado em A: B não tem na memória, mas acha no Redis.
    a.set_data("k", "\"v1\"", Duration::from_secs(60), &["t".into()]);
    a.flush().await;
    assert_eq!(b.get_data("k"), None, "get síncrono só lê a memória");
    assert_eq!(b.load_data("k").await.as_deref(), Some("\"v1\""));
    assert_eq!(
        b.get_data("k").as_deref(),
        Some("\"v1\""),
        "o L1 foi reposto"
    );

    // revalidateTag em A apaga a cópia de B (pub/sub) e o Redis.
    a.revalidate(&["t".into()], &[]);
    let tag = until(|| b.get_data("k").is_none()).await;
    assert_eq!(b.load_data("k").await, None);

    // Um set novo em A tira a cópia velha de B.
    a.set_data("k", "\"v2\"", Duration::from_secs(60), &[]);
    a.flush().await;
    assert_eq!(b.load_data("k").await.as_deref(), Some("\"v2\""));
    a.set_data("k", "\"v3\"", Duration::from_secs(60), &[]);
    let set = until(|| b.get_data("k").is_none()).await;
    assert_eq!(b.load_data("k").await.as_deref(), Some("\"v3\""));

    // Páginas ISR, com variantes, e revalidatePath vindo de B.
    let mut routes = a.route_updates().expect("pub/sub");
    a.set_page("/blog?p=1", page("<html>1"), &["blog".into()]);
    b.remember_route("/blog", &["p".into()]);
    a.flush().await;
    b.flush().await;
    let shared = b.load_page("/blog?p=1").await.expect("página do Redis");
    assert_eq!(&shared.body[..], b"<html>1");
    assert_eq!(shared.brotli.as_deref(), Some(&b"br"[..]));
    assert!(shared.is_fresh());
    let route = tokio::time::timeout(Duration::from_secs(3), routes.recv())
        .await
        .expect("rota anunciada")
        .expect("rota");
    assert_eq!(route, ("/blog".to_owned(), vec!["p".to_owned()]));
    b.revalidate(&[], &["/blog".into()]);
    let path = until(|| a.get_page("/blog?p=1").is_none()).await;
    assert!(a.load_page("/blog?p=1").await.is_none());

    // Uma réplica nova conhece as rotas com ISR já no boot.
    let c = replica(&url, &prefix).await;
    assert!(
        c.take_boot_routes()
            .contains(&("/blog".to_owned(), vec!["p".to_owned()]))
    );

    eprintln!("propagação: revalidateTag {tag:?}, set {set:?}, revalidatePath {path:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn redis_down_means_memory_only() {
    let Some(url) = url() else { return };
    let prefix = format!("rr-down-{}", std::process::id());
    let a = replica(&url, &prefix).await;
    // Uma URL que não responde falha no boot, dentro do prazo.
    let refused = tokio::time::timeout(
        Duration::from_secs(8),
        RedisStore::connect("redis://127.0.0.1:1", None),
    )
    .await;
    assert!(
        matches!(refused, Ok(Err(_)) | Err(_)),
        "conectar num Redis inexistente não pode dar certo"
    );
    // O cache que funciona continua funcionando.
    a.set_data("x", "1", Duration::from_secs(60), &[]);
    assert_eq!(a.get_data("x").as_deref(), Some("1"));
}
