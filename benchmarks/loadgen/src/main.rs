//! Gerador de carga: `connections` conexões keep-alive, cada uma fazendo
//! requisições em sequência durante `duration`. Mede latência até o fim do
//! corpo (a página inteira, incluindo o streaming).

use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use bytes::Bytes;
use clap::Parser;
use hdrhistogram::Histogram;
use http_body_util::{BodyExt, Empty};
use hyper::Request;
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

#[derive(Parser)]
struct Args {
    /// URL alvo (http apenas).
    url: String,
    #[arg(short, long, default_value_t = 64)]
    connections: usize,
    /// Duração da medição em segundos.
    #[arg(short, long, default_value_t = 10)]
    duration: u64,
    /// Aquecimento em segundos (não entra nas métricas).
    #[arg(short, long, default_value_t = 3)]
    warmup: u64,
    /// Rótulo para a linha de resultado.
    #[arg(short, long, default_value = "alvo")]
    label: String,
    /// Header extra em toda requisição (`nome: valor`), ex.:
    /// `-H "accept-encoding: br"`. O corpo não é descomprimido: o KB/resp
    /// do resultado é o que trafega na rede.
    #[arg(short = 'H', long = "header")]
    headers: Vec<String>,
}

struct Stats {
    latency: Histogram<u64>,
    bytes: u64,
    errors: u64,
}

fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    let uri: hyper::Uri = args.url.parse().context("URL inválida")?;
    if uri.scheme_str() != Some("http") {
        bail!("apenas http");
    }
    let authority = uri.authority().context("URL sem host")?.to_string();
    let path = uri.path_and_query().map_or("/", |p| p.as_str()).to_owned();
    let headers: Vec<(String, String)> = args
        .headers
        .iter()
        .map(|h| {
            h.split_once(':')
                .map(|(n, v)| (n.trim().to_owned(), v.trim().to_owned()))
                .context("header no formato nome: valor")
        })
        .collect::<anyhow::Result<_>>()?;
    let headers: &'static [(String, String)] = Box::leak(headers.into_boxed_slice());

    let runtime = tokio::runtime::Runtime::new()?;
    runtime.block_on(async move {
        run_phase(
            &authority,
            &path,
            headers,
            args.connections,
            Duration::from_secs(args.warmup),
        )
        .await?;
        let started = Instant::now();
        let stats = run_phase(
            &authority,
            &path,
            headers,
            args.connections,
            Duration::from_secs(args.duration),
        )
        .await?;
        let elapsed = started.elapsed().as_secs_f64();
        let requests = stats.latency.len();
        let ms = |q: f64| stats.latency.value_at_quantile(q) as f64 / 1000.0;
        println!(
            "| {} | {:.0} | {:.2} | {:.2} | {:.2} | {:.1} | {} |",
            args.label,
            requests as f64 / elapsed,
            ms(0.5),
            ms(0.99),
            stats.latency.max() as f64 / 1000.0,
            stats.bytes as f64 / requests.max(1) as f64 / 1024.0,
            stats.errors,
        );
        Ok(())
    })
}

async fn run_phase(
    authority: &str,
    path: &str,
    headers: &'static [(String, String)],
    connections: usize,
    duration: Duration,
) -> anyhow::Result<Stats> {
    let deadline = Instant::now() + duration;
    let tasks: Vec<_> = (0..connections)
        .map(|_| {
            let authority = authority.to_owned();
            let path = path.to_owned();
            tokio::spawn(async move { connection_loop(&authority, &path, headers, deadline).await })
        })
        .collect();

    let mut total = Stats {
        latency: Histogram::new_with_bounds(1, 60_000_000, 3)?,
        bytes: 0,
        errors: 0,
    };
    for task in tasks {
        let stats = task.await??;
        total.latency.add(&stats.latency)?;
        total.bytes += stats.bytes;
        total.errors += stats.errors;
    }
    Ok(total)
}

async fn connection_loop(
    authority: &str,
    path: &str,
    headers: &[(String, String)],
    deadline: Instant,
) -> anyhow::Result<Stats> {
    let mut stats = Stats {
        latency: Histogram::new_with_bounds(1, 60_000_000, 3)?,
        bytes: 0,
        errors: 0,
    };
    let mut sender = None;
    while Instant::now() < deadline {
        if sender.is_none() {
            let stream = TcpStream::connect(authority).await?;
            stream.set_nodelay(true)?;
            let (s, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
            tokio::spawn(conn);
            sender = Some(s);
        }
        let Some(s) = sender.as_mut() else { continue };

        let mut request = Request::get(path).header("host", authority);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let request = request.body(Empty::<Bytes>::new())?;
        let started = Instant::now();
        let result = async {
            s.ready().await?;
            let response = s.send_request(request).await?;
            let status = response.status();
            let body = response.into_body().collect().await?.to_bytes();
            anyhow::Ok((status, body.len()))
        }
        .await;
        match result {
            Ok((status, len)) if status.is_success() => {
                stats
                    .latency
                    .record(started.elapsed().as_micros().max(1) as u64)?;
                stats.bytes += len as u64;
            }
            Ok((status, _)) => {
                if stats.errors < 3 {
                    eprintln!("resposta {status}");
                }
                stats.errors += 1;
            }
            Err(error) => {
                if stats.errors < 3 {
                    eprintln!("erro: {error:#}");
                }
                stats.errors += 1;
                sender = None; // reconecta
            }
        }
    }
    Ok(stats)
}
