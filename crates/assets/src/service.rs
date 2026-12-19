//! `GET /_oxact/image?url=&w=&q=`: a imagem na largura e no formato
//! certos para o navegador.
//!
//! Ordem, do mais barato ao mais caro:
//!
//! 1. Cache em memória (moka, limitado em bytes).
//! 2. Variante gerada no build (`oxact build`), já em memória.
//! 3. Gerar agora: num pool de threads próprio, fora do isolate e do HTTP,
//!    com fila limitada e timeout. Pedidos iguais simultâneos geram uma vez só.
//!
//! O formato sai do `Accept` (AVIF, senão WebP, senão o original). SVG,
//! AVIF de entrada e animações são servidos como estão.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use serde::Deserialize;
use sha2::Digest;

use crate::config::{Format, ImageConfig};
use crate::process::{self, Effort, Kind, Limits};
use crate::remote::{FetchError, Fetcher, Policy};

/// Prefixo das variantes do build e do manifest (fora dos arquivos públicos).
pub const VARIANT_PREFIX: &str = "/_oxact/img/";
pub const MANIFEST_PATH: &str = "/_oxact/img/config.json";
/// Tempo máximo para gerar uma variante em runtime.
const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);

/// Caminho da variante gerada no build para (`url`, largura, qualidade, formato).
pub fn variant_path(url: &str, width: u32, quality: u8, format: Format) -> String {
    format!(
        "{VARIANT_PREFIX}{}.{width}w.q{quality}.{}",
        url.trim_start_matches('/'),
        format.extension()
    )
}

/// `config.json` gravado no build: a configuração e as dimensões conhecidas.
#[derive(Debug, Default, Clone, Deserialize, serde::Serialize)]
#[serde(default)]
pub struct BuildManifest {
    pub config: ImageConfig,
    /// URL → (largura, altura), já na orientação do EXIF.
    pub images: HashMap<String, (u32, u32)>,
}

/// De onde vêm as imagens locais (`url=/…`).
pub enum Local {
    /// Produção: os arquivos de `dist/client`, em memória.
    Files(HashMap<String, Bytes>),
    /// Dev: busca no Vite (`origin` é o endereço interno dele).
    Dev { origin: String },
}

pub struct ServiceOptions {
    pub manifest: BuildManifest,
    /// Variantes do build: caminho (`/_oxact/img/…`) → bytes.
    pub built: HashMap<String, Bytes>,
    pub local: Local,
    /// Allowlist de rede do servidor (`--allow-net`).
    pub allow_net: Vec<String>,
    /// Cache em disco opcional (`OXACT_IMAGE_CACHE_DIR`).
    pub disk_cache: Option<PathBuf>,
    /// Threads do pool de imagens (padrão: metade das CPUs).
    pub threads: Option<usize>,
}

#[derive(Clone)]
struct Encoded {
    body: Bytes,
    content_type: &'static str,
    etag: HeaderValue,
    cache_control: String,
    /// `PASS` (servida como está) ou `MISS` (gerada agora).
    origin: &'static str,
    svg: bool,
    expires: Option<Instant>,
}

#[derive(Debug, Clone)]
struct Failure {
    status: StatusCode,
    message: String,
}

impl Failure {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

pub struct ImageService {
    config: ImageConfig,
    dims: HashMap<String, (u32, u32)>,
    built: HashMap<String, Bytes>,
    local: Local,
    dev_client: reqwest::Client,
    fetcher: Fetcher,
    cache: moka::future::Cache<String, Arc<Encoded>>,
    pool: rayon::ThreadPool,
    queue: Arc<tokio::sync::Semaphore>,
    disk: Option<PathBuf>,
    encodes: AtomicU64,
}

impl ImageService {
    pub fn new(options: ServiceOptions) -> Self {
        let config = options.manifest.config.normalized();
        let threads = options.threads.unwrap_or_else(|| {
            std::thread::available_parallelism().map_or(1, |n| (n.get() / 2).max(1))
        });
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("rr-image-{i}"))
            .build()
            .expect("pool de imagens");
        let cache = moka::future::Cache::builder()
            .max_capacity(config.cache_bytes)
            .weigher(|key: &String, value: &Arc<Encoded>| {
                u32::try_from(key.len() + value.body.len()).unwrap_or(u32::MAX)
            })
            .build();
        let fetcher = Fetcher::new(Policy {
            patterns: config.remote_patterns.clone(),
            allow_net: options.allow_net,
            allow_local_ip: config.dangerously_allow_local_ip,
        });
        if let Some(dir) = &options.disk_cache {
            let _ = std::fs::create_dir_all(dir);
        }
        Self {
            dims: options.manifest.images,
            built: options.built,
            local: options.local,
            dev_client: reqwest::Client::new(),
            fetcher,
            cache,
            pool,
            queue: Arc::new(tokio::sync::Semaphore::new(threads * 8)),
            disk: options.disk_cache,
            config,
            encodes: AtomicU64::new(0),
        }
    }

    pub fn config(&self) -> &ImageConfig {
        &self.config
    }

    /// Quantas imagens foram codificadas em runtime (para testes e métricas).
    pub fn encodes(&self) -> u64 {
        self.encodes.load(Ordering::Relaxed)
    }

    pub async fn respond(&self, query: &str, headers: &HeaderMap) -> Response<Bytes> {
        match self.resolve(query, headers).await {
            Ok((encoded, state)) => self.ok(&encoded, state, headers),
            Err(failure) => {
                let mut response = Response::new(Bytes::from(failure.message));
                *response.status_mut() = failure.status;
                let h = response.headers_mut();
                h.insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/plain; charset=utf-8"),
                );
                h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                if failure.status == StatusCode::SERVICE_UNAVAILABLE {
                    h.insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
                }
                response
            }
        }
    }

    fn ok(&self, encoded: &Encoded, state: &'static str, request: &HeaderMap) -> Response<Bytes> {
        let not_modified = request.get(header::IF_NONE_MATCH).is_some_and(|v| {
            v.as_bytes()
                .split(|&b| b == b',')
                .any(|t| t.trim_ascii() == encoded.etag.as_bytes())
        });
        let mut response = Response::new(if not_modified {
            Bytes::new()
        } else {
            encoded.body.clone()
        });
        if not_modified {
            *response.status_mut() = StatusCode::NOT_MODIFIED;
        }
        let h = response.headers_mut();
        h.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(encoded.content_type),
        );
        h.insert(header::ETAG, encoded.etag.clone());
        if let Ok(value) = HeaderValue::from_str(&encoded.cache_control) {
            h.insert(header::CACHE_CONTROL, value);
        }
        h.insert(header::VARY, HeaderValue::from_static("accept"));
        h.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        h.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("inline"),
        );
        h.insert("x-oxact-image", HeaderValue::from_static(state));
        if encoded.svg {
            // SVG vai como está: sem script, sem recursos externos.
            h.insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'; sandbox"),
            );
        }
        response
    }

    async fn resolve(
        &self,
        query: &str,
        headers: &HeaderMap,
    ) -> Result<(Arc<Encoded>, &'static str), Failure> {
        let params = Params::parse(query, &self.config)?;
        let accept = headers
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let preferred = self
            .config
            .formats
            .iter()
            .copied()
            .find(|f| accept_has(accept, f.content_type()));
        let source = self.source(&params.url)?;
        let key = format!(
            "{}\0{}\0{}\0{}",
            params.url,
            params.width,
            params.quality,
            preferred.map_or("orig", Format::extension)
        );
        if let Some(hit) = self.cache.get(&key).await
            && hit.expires.is_none_or(|t| t > Instant::now())
        {
            return Ok((hit, "HIT"));
        }
        if let Source::Local(path) = &source
            && let Some(built) = self.built_variant(path, &params, preferred)
        {
            return Ok((Arc::new(built), "BUILD"));
        }
        let encoded = self
            .cache
            .try_get_with(key.clone(), self.generate(source, params, preferred))
            .await
            .map_err(|e: Arc<Failure>| (*e).clone())?;
        if encoded.expires.is_some_and(|t| t <= Instant::now()) {
            self.cache.invalidate(&key).await;
        }
        let state = encoded.origin;
        Ok((encoded, state))
    }

    fn source(&self, url: &str) -> Result<Source, Failure> {
        let bad = |m: &str| Failure::new(StatusCode::BAD_REQUEST, m);
        if url.starts_with('/') && !url.starts_with("//") && !url.contains('\\') {
            if url.contains(['?', '#']) {
                return Err(bad("url local com query string não é permitida"));
            }
            return Ok(Source::Local(url.to_owned()));
        }
        if let Local::Dev { origin } = &self.local
            && let Some(path) = url.strip_prefix(origin.as_str())
            && path.starts_with('/')
        {
            return Ok(Source::Local(
                path.split(['?', '#']).next().unwrap_or(path).to_owned(),
            ));
        }
        let parsed = url::Url::parse(url).map_err(|_| bad("url inválida"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(bad("url precisa ser http(s) ou um caminho local"));
        }
        self.fetcher
            .policy()
            .check(&parsed)
            .map_err(|e| bad(&e.to_string()))?;
        Ok(Source::Remote(parsed))
    }

    /// Variante gerada no build, se houver para esta combinação.
    fn built_variant(
        &self,
        path: &str,
        params: &Params,
        preferred: Option<Format>,
    ) -> Option<Encoded> {
        let Local::Files(files) = &self.local else {
            return None;
        };
        if self.built.is_empty() {
            return None;
        }
        let (width, _) = match self.dims.get(path) {
            Some(dims) => *dims,
            None => {
                let bytes = files.get(path)?;
                let Kind::Raster(format) = process::sniff(bytes) else {
                    return None;
                };
                process::dimensions(bytes, format).ok()?
            }
        };
        let source_format = match process::sniff(files.get(path)?) {
            Kind::Raster(f) => f,
            _ => return None,
        };
        let format = preferred.unwrap_or(source_format);
        let effective = params.width.min(width);
        let body = self
            .built
            .get(&variant_path(path, effective, params.quality, format))?;
        Some(Encoded {
            etag: etag(body),
            body: body.clone(),
            content_type: format.content_type(),
            cache_control: cache_control_local(path),
            origin: "BUILD",
            svg: false,
            expires: None,
        })
    }

    async fn load(&self, source: &Source) -> Result<(Bytes, Option<u64>), Failure> {
        let max = self.config.max_input_bytes;
        let not_found = || Failure::new(StatusCode::NOT_FOUND, "imagem não encontrada");
        match (source, &self.local) {
            (Source::Local(path), Local::Files(files)) => {
                let bytes = files.get(path).cloned().ok_or_else(not_found)?;
                Ok((bytes, None))
            }
            (Source::Local(path), Local::Dev { origin }) => {
                let response = self
                    .dev_client
                    .get(format!("{origin}{path}"))
                    .send()
                    .await
                    .map_err(|e| Failure::new(StatusCode::BAD_GATEWAY, e.to_string()))?;
                if !response.status().is_success() {
                    return Err(not_found());
                }
                let bytes = response
                    .bytes()
                    .await
                    .map_err(|e| Failure::new(StatusCode::BAD_GATEWAY, e.to_string()))?;
                Ok((bytes, None))
            }
            (Source::Remote(url), _) => {
                let fetched = self.fetcher.fetch(url, max).await.map_err(|e| {
                    let status = match e {
                        FetchError::NotAllowed
                        | FetchError::NotInAllowNet(_)
                        | FetchError::PrivateAddress => StatusCode::BAD_REQUEST,
                        FetchError::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
                        FetchError::Upstream(404) => StatusCode::NOT_FOUND,
                        _ => StatusCode::BAD_GATEWAY,
                    };
                    Failure::new(status, e.to_string())
                })?;
                Ok((fetched.bytes, Some(fetched.max_age.unwrap_or(0))))
            }
        }
    }

    async fn generate(
        &self,
        source: Source,
        params: Params,
        preferred: Option<Format>,
    ) -> Result<Arc<Encoded>, Failure> {
        let (bytes, remote_age) = self.load(&source).await?;
        let path = match &source {
            Source::Local(path) => path.clone(),
            Source::Remote(url) => url.to_string(),
        };
        let (cache_control, expires) = match remote_age {
            Some(age) => {
                let ttl = age.max(self.config.minimum_cache_ttl);
                (
                    format!("public, max-age={ttl}"),
                    Some(Instant::now() + Duration::from_secs(ttl)),
                )
            }
            None => (cache_control_local(&path), None),
        };
        let passthrough = |content_type: &'static str, svg: bool| {
            Arc::new(Encoded {
                etag: etag(&bytes),
                body: bytes.clone(),
                content_type,
                cache_control: cache_control.clone(),
                origin: "PASS",
                svg,
                expires,
            })
        };
        let source_format = match process::sniff(&bytes) {
            Kind::Svg => return Ok(passthrough("image/svg+xml", true)),
            Kind::Avif => return Ok(passthrough("image/avif", false)),
            Kind::Unknown => {
                return Err(Failure::new(
                    StatusCode::BAD_REQUEST,
                    "o arquivo não é uma imagem suportada",
                ));
            }
            Kind::Raster(format) => format,
        };
        if process::is_animated(&bytes, source_format) {
            return Ok(passthrough(source_format.content_type(), false));
        }
        let format = match preferred {
            Some(format) => format,
            // Sem AVIF nem WebP no `Accept`: GIF continua GIF, como está.
            None if source_format == Format::Gif => return Ok(passthrough("image/gif", false)),
            None => source_format,
        };

        let disk_file = self.disk.as_ref().map(|dir| {
            let hash = sha2::Sha256::digest(&bytes);
            dir.join(format!(
                "{}.{}w.q{}.{}",
                hex(&hash[..16]),
                params.width,
                params.quality,
                format.extension()
            ))
        });
        if let Some(file) = &disk_file
            && let Ok(cached) = tokio::fs::read(file).await
        {
            let body = Bytes::from(cached);
            return Ok(Arc::new(Encoded {
                etag: etag(&body),
                body,
                content_type: format.content_type(),
                cache_control,
                origin: "DISK",
                svg: false,
                expires,
            }));
        }

        let Ok(permit) = Arc::clone(&self.queue).try_acquire_owned() else {
            return Err(Failure::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "otimizador de imagens ocupado",
            ));
        };
        let limits = Limits {
            max_pixels: self.config.max_pixels,
            max_input_bytes: self.config.max_input_bytes,
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        let input = bytes.clone();
        let (width, quality) = (params.width, params.quality);
        self.pool.spawn(move || {
            let result = process::transform(
                &input,
                source_format,
                width,
                format,
                quality,
                limits,
                Effort::RUNTIME,
            );
            drop(permit);
            let _ = tx.send(result);
        });
        let result = tokio::time::timeout(PROCESS_TIMEOUT, rx)
            .await
            .map_err(|_| {
                Failure::new(
                    StatusCode::GATEWAY_TIMEOUT,
                    "tempo esgotado ao gerar a imagem",
                )
            })?
            .map_err(|_| {
                Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "o pool de imagens caiu")
            })?;
        let body = match result {
            // Sem AVIF/WebP e maior que o original: vai o original.
            Ok(body) if format == source_format && body.len() >= bytes.len() => bytes.clone(),
            Ok(body) => Bytes::from(body),
            Err(
                error @ (process::Error::TooManyPixels { .. } | process::Error::TooLarge { .. }),
            ) => {
                return Err(Failure::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    error.to_string(),
                ));
            }
            Err(error) => {
                return Err(Failure::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    error.to_string(),
                ));
            }
        };
        self.encodes.fetch_add(1, Ordering::Relaxed);
        if let Some(file) = disk_file {
            let body = body.clone();
            tokio::spawn(async move {
                let tmp = file.with_extension("tmp");
                if tokio::fs::write(&tmp, &body).await.is_ok() {
                    let _ = tokio::fs::rename(&tmp, &file).await;
                }
            });
        }
        Ok(Arc::new(Encoded {
            etag: etag(&body),
            body,
            content_type: format.content_type(),
            cache_control,
            origin: "MISS",
            svg: false,
            expires,
        }))
    }
}

enum Source {
    Local(String),
    Remote(url::Url),
}

struct Params {
    url: String,
    width: u32,
    quality: u8,
}

impl Params {
    fn parse(query: &str, config: &ImageConfig) -> Result<Self, Failure> {
        let bad = |m: String| Failure::new(StatusCode::BAD_REQUEST, m);
        let (mut url, mut width, mut quality) = (None, None, None);
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match &*key {
                "url" => url = Some(value.into_owned()),
                "w" => width = Some(value.into_owned()),
                "q" => quality = Some(value.into_owned()),
                _ => {}
            }
        }
        let url = url
            .filter(|u| !u.is_empty())
            .ok_or_else(|| bad("falta o parâmetro url".into()))?;
        let width: u32 = width
            .and_then(|w| w.parse().ok())
            .filter(|w| config.sizes.contains(w))
            .ok_or_else(|| {
                bad(format!(
                    "w precisa ser uma das larguras permitidas: {:?}",
                    config.sizes
                ))
            })?;
        let quality: u8 = match quality {
            None => config.qualities[config.qualities.len() / 2],
            Some(q) => q
                .parse()
                .ok()
                .filter(|q| config.qualities.contains(q))
                .ok_or_else(|| {
                    bad(format!(
                        "q precisa ser uma das qualidades permitidas: {:?}",
                        config.qualities
                    ))
                })?,
        };
        Ok(Self {
            url,
            width,
            quality,
        })
    }
}

/// Arquivos com hash no nome (`/assets/`) nunca mudam.
fn cache_control_local(path: &str) -> String {
    if path.starts_with("/assets/") {
        "public, max-age=31536000, immutable".into()
    } else {
        "public, max-age=3600".into()
    }
}

fn accept_has(accept: &str, content_type: &str) -> bool {
    accept.split(',').any(|part| {
        let mut pieces = part.trim().split(';');
        let kind = pieces.next().unwrap_or("").trim();
        let q = pieces
            .find_map(|p| p.trim().strip_prefix("q="))
            .and_then(|q| q.parse::<f32>().ok())
            .unwrap_or(1.0);
        kind.eq_ignore_ascii_case(content_type) && q > 0.0
    })
}

fn etag(body: &[u8]) -> HeaderValue {
    let hash = sha2::Sha256::digest(body);
    HeaderValue::from_str(&format!("\"{}\"", hex(&hash[..12]))).expect("hex é ASCII")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::tests::sample;

    fn service(files: &[(&str, Vec<u8>)], built: HashMap<String, Bytes>) -> ImageService {
        ImageService::new(ServiceOptions {
            manifest: BuildManifest::default(),
            built,
            local: Local::Files(
                files
                    .iter()
                    .map(|(p, b)| (p.to_string(), Bytes::from(b.clone())))
                    .collect(),
            ),
            allow_net: vec![],
            disk_cache: None,
            threads: Some(2),
        })
    }

    fn accept(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT, HeaderValue::from_str(value).unwrap());
        headers
    }

    const AVIF: &str = "image/avif,image/webp,image/apng,*/*;q=0.8";

    #[tokio::test]
    async fn negotiates_by_accept_and_caches() {
        let jpg = sample(800, 400, Format::Jpeg);
        let images = service(&[("/assets/foto-abc.jpg", jpg)], HashMap::new());
        let q = "url=%2Fassets%2Ffoto-abc.jpg&w=640&q=75";

        let avif = images.respond(q, &accept(AVIF)).await;
        assert_eq!(avif.status(), 200);
        assert_eq!(avif.headers()["content-type"], "image/avif");
        assert_eq!(avif.headers()["x-oxact-image"], "MISS");
        assert_eq!(avif.headers()["vary"], "accept");
        assert!(
            avif.headers()["cache-control"]
                .to_str()
                .unwrap()
                .contains("immutable")
        );

        let again = images.respond(q, &accept(AVIF)).await;
        assert_eq!(again.headers()["x-oxact-image"], "HIT");
        assert_eq!(
            images.encodes(),
            1,
            "o cache em memória evitou codificar de novo"
        );

        let webp = images.respond(q, &accept("image/webp,*/*")).await;
        assert_eq!(webp.headers()["content-type"], "image/webp");
        assert_eq!(
            process::dimensions(webp.body(), Format::Webp).unwrap(),
            (640, 320)
        );
        let jpeg = images.respond(q, &accept("image/png,*/*")).await;
        assert_eq!(
            jpeg.headers()["content-type"],
            "image/jpeg",
            "sem AVIF/WebP: o formato original"
        );
        assert_eq!(images.encodes(), 3);

        // ETag e 304.
        let etag = again.headers()["etag"].clone();
        let mut conditional = accept(AVIF);
        conditional.insert(header::IF_NONE_MATCH, etag);
        let not_modified = images.respond(q, &conditional).await;
        assert_eq!(not_modified.status(), 304);
        assert!(not_modified.body().is_empty());
    }

    #[tokio::test]
    async fn never_upscales() {
        let png = sample(300, 150, Format::Png);
        let images = service(&[("/logo.png", png)], HashMap::new());
        let response = images
            .respond("url=/logo.png&w=1080", &accept("image/webp"))
            .await;
        assert_eq!(response.status(), 200);
        assert_eq!(
            process::dimensions(response.body(), Format::Webp).unwrap(),
            (300, 150)
        );
        assert_eq!(response.headers()["cache-control"], "public, max-age=3600");
    }

    #[tokio::test]
    async fn svg_is_served_untouched() {
        let svg =
            b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>".to_vec();
        let images = service(&[("/icone.svg", svg.clone())], HashMap::new());
        let response = images.respond("url=/icone.svg&w=640", &accept(AVIF)).await;
        assert_eq!(response.status(), 200);
        assert_eq!(&response.body()[..], &svg[..], "bytes idênticos");
        assert_eq!(response.headers()["content-type"], "image/svg+xml");
        assert_eq!(response.headers()["x-oxact-image"], "PASS");
        assert!(
            response.headers()["content-security-policy"]
                .to_str()
                .unwrap()
                .contains("sandbox")
        );
        assert_eq!(images.encodes(), 0, "SVG nunca é decodificado");
    }

    #[tokio::test]
    async fn rejects_what_is_not_allowed() {
        let images = service(
            &[
                ("/a.jpg", sample(64, 64, Format::Jpeg)),
                ("/x.txt", b"oi".to_vec()),
            ],
            HashMap::new(),
        );
        let status = |q: &'static str| {
            let images = &images;
            async move { images.respond(q, &accept(AVIF)).await.status().as_u16() }
        };
        assert_eq!(
            status("url=/a.jpg&w=641").await,
            400,
            "largura fora da allowlist"
        );
        assert_eq!(
            status("url=/a.jpg&w=640&q=33").await,
            400,
            "qualidade fora da allowlist"
        );
        assert_eq!(status("w=640").await, 400);
        assert_eq!(
            status("url=/a.jpg%3Fx%3D1&w=640").await,
            400,
            "query em url local"
        );
        assert_eq!(status("url=//evil.com/a.jpg&w=640").await, 400);
        assert_eq!(
            status("url=https://evil.com/a.jpg&w=640").await,
            400,
            "fora de remotePatterns"
        );
        assert_eq!(status("url=file:///etc/passwd&w=640").await, 400);
        assert_eq!(status("url=/nao-existe.jpg&w=640").await, 404);
        assert_eq!(status("url=/x.txt&w=640").await, 400, "não é imagem");
    }

    #[tokio::test]
    async fn bomb_is_rejected() {
        let mut images = service(
            &[("/grande.png", sample(400, 400, Format::Png))],
            HashMap::new(),
        );
        images.config.max_pixels = 100_000;
        let response = images.respond("url=/grande.png&w=64", &accept(AVIF)).await;
        assert_eq!(response.status(), 413);
        assert_eq!(images.encodes(), 0);
    }

    #[tokio::test]
    async fn serves_build_variants_without_encoding() {
        let jpg = sample(800, 400, Format::Jpeg);
        let variant = Bytes::from_static(b"variante-avif-do-build");
        let built = HashMap::from([(
            variant_path("/assets/f.jpg", 640, 75, Format::Avif),
            variant.clone(),
        )]);
        let images = service(&[("/assets/f.jpg", jpg)], built);
        let response = images
            .respond("url=/assets/f.jpg&w=640", &accept(AVIF))
            .await;
        assert_eq!(response.headers()["x-oxact-image"], "BUILD");
        assert_eq!(response.body(), &variant);
        assert_eq!(images.encodes(), 0);
        // Largura maior que a original: usa a variante da largura original.
        let big = HashMap::from([(
            variant_path("/assets/f.jpg", 800, 75, Format::Avif),
            variant.clone(),
        )]);
        let images = service(&[("/assets/f.jpg", sample(800, 400, Format::Jpeg))], big);
        let response = images
            .respond("url=/assets/f.jpg&w=1080", &accept(AVIF))
            .await;
        assert_eq!(response.headers()["x-oxact-image"], "BUILD");
    }
}
