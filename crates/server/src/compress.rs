//! Compressão do HTML renderizado, em streaming.
//!
//! Cada pedaço que o React escreve é comprimido e descarregado (flush) na
//! hora: o navegador recebe o shell e cada Suspense resolvido sem esperar o
//! fim da página. O custo é alguns bytes por flush, pouco perto do ganho.

use std::io::Write;

use bytes::Bytes;
use futures::{Stream, StreamExt};

use crate::options::Compression;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    Brotli,
    Zstd,
    Gzip,
}

impl Encoding {
    pub(crate) fn header(self) -> &'static str {
        match self {
            Self::Brotli => "br",
            Self::Zstd => "zstd",
            Self::Gzip => "gzip",
        }
    }
}

/// Melhor codificação aceita pelo cliente: maior `q`; no empate, brotli,
/// depois zstd, depois gzip. `identity` e codificações desconhecidas: `None`.
pub(crate) fn negotiate(accept_encoding: &str) -> Option<Encoding> {
    let mut best: Option<(f32, Encoding)> = None;
    let mut wildcard = None;
    let mut seen = [false; 3];
    for part in accept_encoding.split(',') {
        let mut pieces = part.trim().split(';');
        let name = pieces.next().unwrap_or("").trim();
        let q = pieces
            .find_map(|p| p.trim().strip_prefix("q="))
            .and_then(|q| q.trim().parse::<f32>().ok())
            .unwrap_or(1.0);
        let encoding = if name.eq_ignore_ascii_case("br") {
            Encoding::Brotli
        } else if name.eq_ignore_ascii_case("zstd") {
            Encoding::Zstd
        } else if name.eq_ignore_ascii_case("gzip") || name.eq_ignore_ascii_case("x-gzip") {
            Encoding::Gzip
        } else {
            if name == "*" {
                wildcard = Some(q);
            }
            continue;
        };
        seen[encoding as usize] = true;
        consider(&mut best, q, encoding);
    }
    // `*` vale para as codificações não citadas.
    if let Some(q) = wildcard {
        for encoding in [Encoding::Brotli, Encoding::Zstd, Encoding::Gzip] {
            if !seen[encoding as usize] {
                consider(&mut best, q, encoding);
            }
        }
    }
    best.map(|(_, encoding)| encoding)
}

fn consider(best: &mut Option<(f32, Encoding)>, q: f32, encoding: Encoding) {
    if q <= 0.0 {
        return;
    }
    // A ordem do enum é a preferência do servidor no empate.
    let better = match best {
        None => true,
        Some((best_q, best_encoding)) => {
            q > *best_q || (q == *best_q && (encoding as u8) < (*best_encoding as u8))
        }
    };
    if better {
        *best = Some((q, encoding));
    }
}

/// Janela de 1 MiB (2^20): cobre páginas grandes sem reservar os 4 MiB do
/// padrão do brotli em cada resposta simultânea.
const WINDOW_LOG: u32 = 20;

pub(crate) enum Encoder {
    Brotli(Box<brotli::CompressorWriter<Vec<u8>>>),
    Zstd(zstd::stream::write::Encoder<'static, Vec<u8>>),
    Gzip(flate2::write::GzEncoder<Vec<u8>>),
}

impl Encoder {
    pub(crate) fn new(encoding: Encoding, options: &Compression) -> std::io::Result<Self> {
        Ok(match encoding {
            Encoding::Brotli => Self::Brotli(Box::new(brotli::CompressorWriter::new(
                Vec::new(),
                4096,
                options.brotli_quality.min(11),
                WINDOW_LOG,
            ))),
            Encoding::Zstd => {
                let mut encoder =
                    zstd::stream::write::Encoder::new(Vec::new(), options.zstd_level)?;
                encoder.window_log(WINDOW_LOG)?;
                Self::Zstd(encoder)
            }
            Encoding::Gzip => Self::Gzip(flate2::write::GzEncoder::new(
                Vec::new(),
                flate2::Compression::new(options.gzip_level.min(9)),
            )),
        })
    }

    /// Comprime `data` e descarrega: o que sai já pode ir para a rede.
    pub(crate) fn write(&mut self, data: &[u8]) -> std::io::Result<Bytes> {
        let out = match self {
            Self::Brotli(w) => {
                w.write_all(data)?;
                w.flush()?;
                w.get_mut()
            }
            Self::Zstd(w) => {
                w.write_all(data)?;
                w.flush()?;
                w.get_mut()
            }
            Self::Gzip(w) => {
                w.write_all(data)?;
                w.flush()?;
                w.get_mut()
            }
        };
        Ok(Bytes::from(std::mem::take(out)))
    }

    /// Fecha o stream comprimido (o resto e o rodapé do formato).
    pub(crate) fn finish(self) -> std::io::Result<Bytes> {
        let out = match self {
            Self::Brotli(w) => w.into_inner(),
            Self::Zstd(w) => w.finish()?,
            Self::Gzip(w) => w.finish()?,
        };
        Ok(Bytes::from(out))
    }
}

/// Um corpo inteiro de uma vez (resposta completa).
pub(crate) fn compress_all(
    encoding: Encoding,
    options: &Compression,
    data: &[u8],
) -> std::io::Result<Bytes> {
    let mut encoder = Encoder::new(encoding, options)?;
    let head = encoder.write_partial(data)?;
    let tail = encoder.finish()?;
    if head.is_empty() {
        return Ok(tail);
    }
    let mut out = Vec::with_capacity(head.len() + tail.len());
    out.extend_from_slice(&head);
    out.extend_from_slice(&tail);
    Ok(Bytes::from(out))
}

impl Encoder {
    /// Como `write`, sem flush (para quem vai chamar `finish` em seguida).
    fn write_partial(&mut self, data: &[u8]) -> std::io::Result<Bytes> {
        let out = match self {
            Self::Brotli(w) => {
                w.write_all(data)?;
                w.get_mut()
            }
            Self::Zstd(w) => {
                w.write_all(data)?;
                w.get_mut()
            }
            Self::Gzip(w) => {
                w.write_all(data)?;
                w.get_mut()
            }
        };
        Ok(Bytes::from(std::mem::take(out)))
    }
}

/// Corpo em streaming comprimido pedaço a pedaço.
pub(crate) fn compress_stream<S>(
    body: S,
    encoder: Encoder,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static
where
    S: Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static,
{
    futures::stream::unfold(
        (Box::pin(body), Some(encoder)),
        |(mut body, mut encoder)| async move {
            let current = encoder.as_mut()?;
            loop {
                return match body.next().await {
                    Some(Ok(chunk)) => match current.write(&chunk) {
                        // O encoder ainda segura os bytes: espera o próximo.
                        Ok(out) if out.is_empty() => continue,
                        Ok(out) => Some((Ok(out), (body, encoder))),
                        Err(error) => Some((Err(error), (body, None))),
                    },
                    Some(Err(error)) => Some((Err(error), (body, None))),
                    None => {
                        let tail = encoder.take()?.finish();
                        Some((tail, (body, None)))
                    }
                };
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use super::*;

    fn decode(encoding: Encoding, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        match encoding {
            Encoding::Brotli => {
                brotli::Decompressor::new(data, 4096)
                    .read_to_end(&mut out)
                    .unwrap();
            }
            Encoding::Zstd => out = zstd::decode_all(data).unwrap(),
            Encoding::Gzip => {
                flate2::read::GzDecoder::new(data)
                    .read_to_end(&mut out)
                    .unwrap();
            }
        }
        out
    }

    #[test]
    fn negotiation() {
        assert_eq!(negotiate("gzip, deflate, br, zstd"), Some(Encoding::Brotli));
        assert_eq!(negotiate("gzip, zstd"), Some(Encoding::Zstd));
        assert_eq!(negotiate("gzip"), Some(Encoding::Gzip));
        assert_eq!(negotiate("br;q=0, gzip"), Some(Encoding::Gzip));
        assert_eq!(negotiate("br;q=0.5, gzip;q=0.9"), Some(Encoding::Gzip));
        assert_eq!(negotiate("identity"), None);
        assert_eq!(negotiate(""), None);
        assert_eq!(negotiate("*"), Some(Encoding::Brotli));
        assert_eq!(negotiate("br;q=0, *"), Some(Encoding::Zstd));
        assert_eq!(negotiate("deflate"), None);
    }

    #[test]
    fn every_chunk_is_decodable_on_its_own() {
        let options = Compression::default();
        let html = "<div class=\"item\">oxact</div>".repeat(100);
        for encoding in [Encoding::Brotli, Encoding::Zstd, Encoding::Gzip] {
            let mut encoder = Encoder::new(encoding, &options).unwrap();
            let first = encoder.write(html.as_bytes()).unwrap();
            assert!(!first.is_empty(), "{encoding:?}: o flush entrega o pedaço");
            assert!(first.len() < html.len() / 5, "{encoding:?}: comprime");
            let second = encoder.write(b"<p>fim</p>").unwrap();
            let tail = encoder.finish().unwrap();
            let all = [first.as_ref(), second.as_ref(), tail.as_ref()].concat();
            assert_eq!(
                decode(encoding, &all),
                format!("{html}<p>fim</p>").as_bytes()
            );

            let whole = compress_all(encoding, &options, html.as_bytes()).unwrap();
            assert_eq!(decode(encoding, &whole), html.as_bytes());
        }
    }

    #[tokio::test]
    async fn stream_keeps_chunks_and_order() {
        let options = Compression::default();
        let chunks = ["<html>", "<body>", "<p>oi</p>", "</body></html>"]
            .map(|c| Ok(Bytes::from_static(c.as_bytes())));
        let body = futures::stream::iter(chunks);
        let encoder = Encoder::new(Encoding::Gzip, &options).unwrap();
        let parts: Vec<Bytes> = compress_stream(body, encoder)
            .map(Result::unwrap)
            .collect()
            .await;
        assert!(parts.len() >= 4, "um pedaço comprimido por pedaço do React");
        let all: Vec<u8> = parts.concat();
        assert_eq!(
            decode(Encoding::Gzip, &all),
            b"<html><body><p>oi</p></body></html>"
        );
    }

    /// Custo de CPU e tamanho por página, para o BENCHMARKS.md:
    /// `OXACT_BENCH_HTML=pagina.html cargo test --release -p oxact-server
    /// compress_cost -- --ignored --nocapture`. Usa o menor tempo de várias
    /// rodadas (o menos afetado por outros processos na máquina).
    #[test]
    #[ignore = "medição manual"]
    fn compress_cost() {
        let Ok(path) = std::env::var("OXACT_BENCH_HTML") else {
            return;
        };
        let html = std::fs::read(path).unwrap();
        // Pedaços do tamanho que o React entrega no streaming (~8 KiB).
        let chunks: Vec<&[u8]> = html.chunks(8 * 1024).collect();
        let options = Compression::default();
        println!("página: {} bytes, {} pedaços", html.len(), chunks.len());
        let cases = [
            ("brotli q4", Encoding::Brotli, options.clone()),
            (
                "brotli q5",
                Encoding::Brotli,
                Compression {
                    brotli_quality: 5,
                    ..options.clone()
                },
            ),
            ("zstd 3", Encoding::Zstd, options.clone()),
            ("gzip padrão", Encoding::Gzip, options.clone()),
            (
                "gzip 1",
                Encoding::Gzip,
                Compression {
                    gzip_level: 1,
                    ..options.clone()
                },
            ),
            (
                "gzip 3",
                Encoding::Gzip,
                Compression {
                    gzip_level: 3,
                    ..options.clone()
                },
            ),
            (
                "gzip 5",
                Encoding::Gzip,
                Compression {
                    gzip_level: 5,
                    ..options.clone()
                },
            ),
        ];
        for (name, encoding, options) in cases {
            let mut best_whole = std::time::Duration::MAX;
            let mut best_stream = std::time::Duration::MAX;
            let (mut whole_len, mut stream_len) = (0, 0);
            for _ in 0..30 {
                let started = std::time::Instant::now();
                whole_len = compress_all(encoding, &options, &html).unwrap().len();
                best_whole = best_whole.min(started.elapsed());

                let started = std::time::Instant::now();
                let mut encoder = Encoder::new(encoding, &options).unwrap();
                stream_len = chunks
                    .iter()
                    .map(|c| encoder.write(c).unwrap().len())
                    .sum::<usize>()
                    + encoder.finish().unwrap().len();
                best_stream = best_stream.min(started.elapsed());
            }
            println!(
                "{name:10} inteira: {:6.0} µs {:6} bytes ({:4.1}%) · streaming: {:6.0} µs {:6} bytes",
                best_whole.as_secs_f64() * 1e6,
                whole_len,
                whole_len as f64 * 100.0 / html.len() as f64,
                best_stream.as_secs_f64() * 1e6,
                stream_len,
            );
        }
    }
}
