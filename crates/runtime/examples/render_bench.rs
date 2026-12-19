//! Mede só o SSR (JS + ponte com o Rust), sem HTTP: quantas renderizações por
//! segundo um isolate faz com o snapshot de um app já construído.
//!
//! Uso: cargo run --release -p oxact-runtime --example render_bench -- \
//!        <dist/server/snapshot.bin> <url> [renderizações] [simultâneas] [isolates]

use std::sync::Arc;
use std::time::Instant;

use oxact_runtime::{Output, PoolOptions, RenderInput, RenderPool, ServerSource};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let snapshot = std::fs::read(&args[1]).expect("snapshot");
    let url = args[2].clone();
    let label = url.clone();
    let total: usize = args.get(3).map_or(50_000, |v| v.parse().unwrap());
    let concurrency: usize = args.get(4).map_or(32, |v| v.parse().unwrap());
    let workers: usize = args.get(5).map_or(1, |v| v.parse().unwrap());
    let pool = RenderPool::start(
        ServerSource::Snapshot(snapshot.into()),
        PoolOptions {
            workers,
            ..Default::default()
        },
    )
    .expect("pool");
    let pool = Arc::new(pool);

    let bench_pool = Arc::clone(&pool);
    let run = move |count: usize| {
        let pool = Arc::clone(&bench_pool);
        let url = url.clone();
        async move {
            let left = Arc::new(std::sync::atomic::AtomicUsize::new(count));
            let bytes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let tasks: Vec<_> = (0..concurrency)
                .map(|_| {
                    let (pool, url, left, bytes) = (
                        Arc::clone(&pool),
                        url.clone(),
                        Arc::clone(&left),
                        Arc::clone(&bytes),
                    );
                    tokio::task::spawn(async move {
                        while left
                            .try_update(
                                std::sync::atomic::Ordering::Relaxed,
                                std::sync::atomic::Ordering::Relaxed,
                                |n| n.checked_sub(1),
                            )
                            .is_ok()
                        {
                            let input = RenderInput {
                                url: url.clone(),
                                bootstrap_modules: vec![],
                                session: None,
                                ..Default::default()
                            };
                            let mut stream = pool.render(input).await.expect("render");
                            while let Some(output) = stream.next().await {
                                if let Output::Chunk(chunk) = output.expect("chunk") {
                                    bytes.fetch_add(
                                        chunk.len(),
                                        std::sync::atomic::Ordering::Relaxed,
                                    );
                                }
                            }
                        }
                    })
                })
                .collect();
            for task in tasks {
                task.await.unwrap();
            }
            bytes.load(std::sync::atomic::Ordering::Relaxed)
        }
    };
    // Na thread do isolate (como o HTTP no modo `isolates`) ou, com
    // RENDER_BENCH_REMOTE=1, de outra thread (como o HTTP compartilhado).
    let local = std::env::var("RENDER_BENCH_REMOTE").is_err();
    let measure = async move {
        run(total / 5).await; // aquecimento
        let started = Instant::now();
        let bytes = run(total).await;
        (bytes, started.elapsed())
    };
    let (bytes, elapsed) = if local {
        Arc::clone(&pool).spawn_on(0, measure).await.unwrap()
    } else {
        measure.await
    };
    println!(
        "{label}: {:.0} renders/s, {:.1} us/render, {} B/render",
        total as f64 / elapsed.as_secs_f64(),
        elapsed.as_secs_f64() * 1e6 / total as f64,
        bytes / total
    );
}
