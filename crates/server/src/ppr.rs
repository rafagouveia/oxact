//! PPR nativo (ADR-0017): o shell de uma página com `export const ppr = true`
//! é pré-renderizado uma vez, sem sessão nem headers, e fica no cache do Rust.
//! A cada requisição o Rust manda o shell no primeiro byte, sem rodar JS, e em
//! paralelo pede ao isolate o `resume` só dos buracos, que entram no mesmo
//! stream.
//!
//! - O shell nunca vê a requisição: o prerender recebe a URL canônica e mais
//!   nada (sem sessão, sem headers, sem cookies). O que lê sessão, `headers()`,
//!   `cookies()` ou `connection()` vira buraco (ou erro, no loader).
//! - O nonce da CSP é por resposta: o prerender usa um marcador aleatório, e o
//!   Rust o troca pelo nonce de cada resposta ao enviar (as posições ficam
//!   guardadas com o shell).
//! - O shell entra no cache com as tags da rota e a tag do caminho: o
//!   `revalidateTag`/`revalidatePath` o invalida como no ISR. Sem shell, a
//!   requisição segue o SSR normal (MISS) e o shell é refeito em segundo plano.
//! - Em dev nada é guardado: cada requisição faz o prerender e o resume, para
//!   o erro aparecer na hora.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use futures::StreamExt;
use oxact_runtime::cache::CachedPage;
use oxact_runtime::{Output, RenderInput};
use serde::Deserialize;

use crate::isr::{self, Directive};
use crate::{App, apply_head, compress, header_str};

/// Chave do shell no cache compartilhado (ao lado das páginas ISR e do Flight).
const KEY_PREFIX: &str = "/_oxact/ppr";
/// Campos internos guardados junto do shell (nunca vão ao cliente).
const STATE_HEADER: &str = "x-oxact-ppr-state";
const MARKER_HEADER: &str = "x-oxact-ppr-nonce";
const OFFSETS_HEADER: &str = "x-oxact-ppr-offsets";
/// O valor da diretiva da rota começa assim (no mesmo header do ISR).
const DIRECTIVE_PREFIX: &str = "ppr;";
/// Headers que o prerender pode pôr na resposta.
const SHELL_HEADERS: &[&str] = &["link", "vary", "content-language", "x-robots-tag"];
const KNOWN_PATHS: u64 = 50_000;
/// Shells maiores que isso não são guardados (a página segue no SSR).
const MAX_SHELL_BYTES: usize = 5 * 1024 * 1024;
/// O que a resposta fecha se o resume falhar (o shell não tem o fim).
const DOCUMENT_END: &[u8] = b"</body></html>";

pub(crate) struct Ppr {
    /// Caminhos com PPR (aprendidos da resposta do SSR) e a query da chave.
    known: moka::sync::Cache<String, Arc<[String]>>,
    /// Shells sendo pré-renderizados (um por chave).
    building: Mutex<HashSet<String>>,
    /// `oxact dev`: nada vai para o cache.
    dev: bool,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// A diretiva de PPR do SSR (`ppr;revalidate;tags;query`), removida dos headers.
pub(crate) fn take_directive(headers: &mut Vec<(String, String)>) -> Option<Directive> {
    let index = headers
        .iter()
        .position(|(name, value)| name == "x-oxact-cache" && value.starts_with(DIRECTIVE_PREFIX))?;
    let (name, value) = headers.remove(index);
    let mut single = vec![(name, value[DIRECTIVE_PREFIX.len()..].to_owned())];
    isr::take_directive(&mut single)
}

fn cache_key(key: &str) -> String {
    format!("{KEY_PREFIX}{key}")
}

/// Um shell pronto: o HTML (com o marcador no lugar do nonce), os headers e o
/// estado adiado do React (`None`: a página inteira é estática).
#[derive(Debug)]
pub(crate) struct Shell {
    html: Bytes,
    headers: Vec<(String, String)>,
    marker: Option<String>,
    offsets: Vec<usize>,
    state: Option<String>,
    directive: Directive,
}

#[derive(Deserialize)]
struct Prerendered {
    status: u16,
    #[serde(default)]
    headers: Vec<(String, String)>,
    html: String,
    state: Option<String>,
    directive: String,
}

impl Ppr {
    pub(crate) fn new(dev: bool) -> Self {
        Self {
            known: moka::sync::Cache::new(KNOWN_PATHS),
            building: Mutex::default(),
            dev,
        }
    }

    /// A chave da URL (o caminho e só a query da lista da rota), se o caminho
    /// tem PPR.
    pub(crate) fn canonical(&self, url: &str) -> Option<String> {
        let path = url.split_once('?').map_or(url, |(path, _)| path);
        let allow = self.known.get(path)?;
        Some(isr::canonical_url(url, &allow))
    }

    /// O SSR de `url` disse que a rota tem PPR: guarda o caminho e, se o shell
    /// não está no cache, começa a pré-renderizá-lo.
    pub(crate) fn learn(&self, app: &Arc<App>, url: &str, directive: &Directive) {
        let path = url.split_once('?').map_or(url, |(path, _)| path);
        let cache = app.pool.cache();
        // Rota nova (ou com outra query): o L2 e as outras réplicas ficam
        // sabendo, com o prefixo do PPR (`cache_store::connect_isr`).
        if !self.dev
            && cache.tiered_reads()
            && self.known.get(path).is_none_or(|q| q != directive.query)
        {
            cache.remember_route(&cache_key(path), &directive.query);
        }
        self.known
            .insert(path.to_owned(), Arc::clone(&directive.query));
        if self.dev {
            return;
        }
        let key = isr::canonical_url(url, &directive.query);
        if cache.get_page(&cache_key(&key)).is_none() {
            self.ensure(app, &key);
        }
    }

    /// Uma rota com PPR que veio do L2 (boot) ou de outra réplica: `route` é a
    /// chave com o prefixo do PPR. `false` se não for uma rota do PPR.
    pub(crate) fn learn_route(&self, route: &str, query: &[String]) -> bool {
        let Some(path) = route.strip_prefix(KEY_PREFIX) else {
            return false;
        };
        self.known.insert(path.to_owned(), query.into());
        true
    }

    /// Pré-renderiza o shell de `key` em segundo plano (um por vez por chave).
    pub(crate) fn ensure(&self, app: &Arc<App>, key: &str) {
        if self.dev || !lock(&self.building).insert(key.to_owned()) {
            return;
        }
        let app = Arc::clone(app);
        let key = key.to_owned();
        tokio::spawn(async move {
            if let Err(error) = build(&app, &key).await {
                tracing::warn!(url = %key, %error, "PPR: o shell não foi gerado; a página segue no SSR");
            }
            if let Some(ppr) = app.ppr.as_ref() {
                lock(&ppr.building).remove(&key);
            }
        });
    }

    /// Pré-renderiza e guarda agora (aquecimento): `Ok(true)` se há shell.
    pub(crate) async fn warm(&self, app: &Arc<App>, key: &str) -> Result<bool, String> {
        // O SSR do aquecimento pode já ter começado este shell: espera por ele.
        let deadline = Instant::now() + WARM_TIMEOUT;
        while lock(&self.building).contains(key) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        if app.pool.cache().get_page(&cache_key(key)).is_some() {
            return Ok(true);
        }
        build(app, key).await.map(|_| true)
    }

    /// Resposta com o shell do cache e os buracos do resume. `None`: não há
    /// shell (ainda): a requisição segue o SSR normal.
    pub(crate) async fn serve(
        &self,
        app: &Arc<App>,
        key: &str,
        request: &HeaderMap,
        session: Option<serde_json::Value>,
    ) -> Option<Response> {
        // `ppr shell`: de onde o shell veio (HIT, STALE, MISS ou DEV).
        let span = crate::observe::span("ppr", "shell");
        let (page, state) = if self.dev {
            // Dev: o shell de agora, com o código de agora.
            match prerender(app, key).await {
                Ok(shell) => (Arc::new(shell.into_page()), "DEV"),
                Err(error) => {
                    tracing::error!(url = %key, %error, "PPR");
                    let body = format!("PPR: {error}");
                    return Some((StatusCode::INTERNAL_SERVER_ERROR, body).into_response());
                }
            }
        } else {
            let cache = app.pool.cache();
            // Memória primeiro; com Redis ou disco, o L2 (outra réplica fez o
            // shell, ou ele voltou do disco, do mesmo build).
            let page = match cache.get_page(&cache_key(key)) {
                Some(page) => Some(page),
                None if cache.tiered_reads() => cache.load_page(&cache_key(key)).await,
                None => None,
            };
            let Some(page) = page else {
                crate::observe::outcome(&span, "MISS", None);
                self.ensure(app, key);
                return None;
            };
            if page.is_fresh() {
                (page, "HIT")
            } else {
                // Velho: serve e refaz em segundo plano, como no ISR.
                self.ensure(app, key);
                (page, "STALE")
            }
        };
        crate::observe::outcome(&span, state, None);
        drop(span);
        Some(respond(app, key, &page, state, request, session).await)
    }
}

/// O locale de um caminho interno (i18n): o do prefixo, ou o padrão.
fn locale_of(app: &App, url: &str) -> Option<String> {
    let config = app.edge.current_config();
    let i18n = config.i18n.as_ref()?;
    let path = url.split_once('?').map_or(url, |(path, _)| path);
    Some(
        i18n.locale_of(path)
            .unwrap_or(&i18n.default_locale)
            .to_owned(),
    )
}

/// O prerender do shell no isolate (sem sessão nem headers).
async fn prerender(app: &Arc<App>, key: &str) -> Result<Shell, String> {
    // Com CSP, um marcador aleatório no lugar do nonce (trocado a cada resposta).
    let marker = app.headers.csp_for("").map(|_| oxact_security::nonce());
    let payload = serde_json::json!({
        "url": key,
        "nonce": marker,
        "bootstrapModules": app.bootstrap_modules,
        // O shell é um por locale (o caminho interno já o tem).
        "locale": locale_of(app, key),
    });
    let value = app
        .pool
        .invoke("oxact:prerender", payload)
        .await
        .map_err(|e| e.0)?;
    let rendered: Prerendered =
        serde_json::from_value(value).map_err(|e| format!("resposta inválida: {e}"))?;
    if rendered.status != 200 {
        return Err(format!("o prerender respondeu {}", rendered.status));
    }
    if rendered.html.len() > MAX_SHELL_BYTES {
        return Err("shell grande demais".into());
    }
    let mut directive = vec![("x-oxact-cache".to_owned(), rendered.directive)];
    let directive = take_directive(&mut directive).ok_or("diretiva de PPR inválida")?;
    let offsets = marker
        .as_deref()
        .map(|m| rendered.html.match_indices(m).map(|(i, _)| i).collect())
        .unwrap_or_default();
    let headers = rendered
        .headers
        .into_iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value))
        .filter(|(name, value)| {
            SHELL_HEADERS.contains(&name.as_str()) && HeaderValue::from_str(value).is_ok()
        })
        .collect();
    Ok(Shell {
        html: Bytes::from(rendered.html),
        headers,
        marker,
        offsets,
        state: rendered.state,
        directive,
    })
}

impl Shell {
    fn into_page(self) -> CachedPage {
        let mut headers = self.headers;
        if let Some(state) = self.state {
            headers.push((STATE_HEADER.to_owned(), state));
        }
        if let Some(marker) = self.marker {
            headers.push((MARKER_HEADER.to_owned(), marker));
            let offsets: Vec<String> = self.offsets.iter().map(usize::to_string).collect();
            headers.push((OFFSETS_HEADER.to_owned(), offsets.join(",")));
        }
        CachedPage {
            status: 200,
            headers,
            body: self.html,
            // O shell nunca sai sozinho: comprime junto com os buracos.
            brotli: None,
            gzip: None,
            etag: String::new(),
            created: Instant::now(),
            revalidate: self.directive.revalidate,
            // A query da chave vai junto para o L2 (outra réplica reconhece a rota).
            query: self.directive.query.to_vec(),
        }
    }
}

/// Pré-renderiza e guarda o shell de `key`.
async fn build(app: &Arc<App>, key: &str) -> Result<(), String> {
    let started = Instant::now();
    let shell = prerender(app, key).await?;
    let mut tags = shell.directive.tags.clone();
    // `revalidatePath("/x")` invalida o shell de `/x` (qualquer query).
    let path = key.split_once('?').map_or(key, |(path, _)| path);
    tags.push(format!("path:{path}"));
    let holes = shell.state.is_some();
    let bytes = shell.html.len();
    app.pool
        .cache()
        .set_page(&cache_key(key), shell.into_page(), &tags);
    tracing::debug!(
        url = %key,
        bytes,
        holes,
        ms = started.elapsed().as_millis() as u64,
        "PPR: shell pronto"
    );
    Ok(())
}

fn internal<'a>(page: &'a CachedPage, name: &str) -> Option<&'a str> {
    page.headers
        .iter()
        .find(|(n, _)| n == name)
        .map(|(_, v)| v.as_str())
}

/// O shell com o nonce desta resposta no lugar do marcador.
fn with_nonce(page: &CachedPage, nonce: &str) -> Bytes {
    let (Some(marker), Some(offsets)) = (
        internal(page, MARKER_HEADER),
        internal(page, OFFSETS_HEADER),
    ) else {
        return page.body.clone();
    };
    let offsets: Vec<usize> = offsets.split(',').filter_map(|o| o.parse().ok()).collect();
    if offsets.is_empty() {
        return page.body.clone();
    }
    let body = &page.body;
    let mut out = bytes::BytesMut::with_capacity(body.len() + offsets.len() * nonce.len());
    let mut last = 0;
    for offset in offsets {
        if offset < last || offset + marker.len() > body.len() {
            break;
        }
        out.extend_from_slice(&body[last..offset]);
        out.extend_from_slice(nonce.as_bytes());
        last = offset + marker.len();
    }
    out.extend_from_slice(&body[last..]);
    out.freeze()
}

async fn respond(
    app: &Arc<App>,
    key: &str,
    page: &CachedPage,
    state: &'static str,
    request: &HeaderMap,
    session: Option<serde_json::Value>,
) -> Response {
    // Nonce novo por resposta, como no SSR: o shell guardado recebe este.
    let csp = app.headers.csp();
    let nonce = csp.as_ref().map(|(nonce, _)| nonce.clone());
    let shell = with_nonce(page, nonce.as_deref().unwrap_or(""));
    let resume = internal(page, STATE_HEADER).map(str::to_owned);
    let holes = resume.is_some();

    let body: futures::stream::BoxStream<'static, Result<Bytes, std::io::Error>> = match resume {
        None => futures::stream::once(async move { Ok(shell) }).boxed(),
        Some(resume) => {
            let input = RenderInput {
                url: key.to_owned(),
                kind: Some("resume"),
                ppr: Some(resume),
                bootstrap_modules: app.bootstrap_modules.clone(),
                session,
                nonce,
                // O locale que o Rust garante (o draft mode nunca chega aqui:
                // em preview a página segue o SSR, sem PPR).
                headers: crate::draft::trusted_headers(
                    crate::edge::request_headers(request),
                    false,
                    locale_of(app, key).as_deref(),
                ),
                ..Default::default()
            };
            // O isolate começa os buracos enquanto o shell vai para a rede.
            let pool = app.pool.clone();
            let span = crate::observe::span("ppr", "resume");
            let pending = tokio::spawn(async move { pool.render(input).await });
            let holes = futures::stream::once(async move {
                match pending.await {
                    Ok(Ok(stream)) => resume_stream(stream, span).boxed(),
                    Ok(Err(error)) => {
                        crate::observe::outcome(&span, "error", Some(&error.to_string()));
                        failed(&error.to_string())
                    }
                    Err(error) => {
                        crate::observe::outcome(&span, "error", Some(&error.to_string()));
                        failed(&error.to_string())
                    }
                }
            })
            .flatten();
            futures::stream::once(async move { Ok(shell) })
                .chain(holes)
                .boxed()
        }
    };

    let compression = &app.options.compression;
    let encoding = if compression.enabled {
        compress::negotiate(header_str(request, header::ACCEPT_ENCODING))
    } else {
        None
    };
    let mut used = None;
    let mut response = match encoding.map(|e| (e, compress::Encoder::new(e, compression))) {
        Some((encoding, Ok(encoder))) => {
            used = Some(encoding);
            Response::new(Body::from_stream(compress::compress_stream(body, encoder)))
        }
        _ => Response::new(Body::from_stream(body)),
    };
    let public: Vec<(String, String)> = page
        .headers
        .iter()
        .filter(|(name, _)| !name.starts_with("x-oxact-"))
        .cloned()
        .collect();
    apply_head(&mut response, 200, &public);
    let out = response.headers_mut();
    if let Some((_, (name, value))) = csp
        && let (Ok(name), Ok(value)) = (
            axum::http::HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        )
    {
        out.insert(name, value);
    }
    // Os buracos são desta requisição; sem buracos, o shell é a página.
    let cache_control = if holes {
        HeaderValue::from_static("private, no-store")
    } else {
        HeaderValue::from_static("private, no-cache")
    };
    out.insert(header::CACHE_CONTROL, cache_control);
    out.insert("x-oxact-cache", HeaderValue::from_static(state));
    out.insert(
        "x-oxact-ppr",
        HeaderValue::from_static(if holes { "resume" } else { "static" }),
    );
    if compression.enabled {
        out.append(header::VARY, HeaderValue::from_static("accept-encoding"));
        if let Some(encoding) = used {
            out.insert(
                header::CONTENT_ENCODING,
                HeaderValue::from_static(encoding.header()),
            );
        }
    }
    response
}

/// O resume não começou: o shell fica com os fallbacks, e o documento fecha.
fn failed(error: &str) -> futures::stream::BoxStream<'static, Result<Bytes, std::io::Error>> {
    tracing::error!(%error, "PPR: o resume não começou");
    futures::stream::once(async { Ok(Bytes::from_static(DOCUMENT_END)) }).boxed()
}

/// Os pedaços do resume. Num erro, fecha o documento em vez de cortar a
/// conexão: os buracos ficam com o fallback e o React os renderiza no cliente.
fn resume_stream(
    stream: oxact_runtime::RenderStream,
    span: tracing::Span,
) -> impl futures::Stream<Item = Result<Bytes, std::io::Error>> {
    // O span `ppr resume` vive até o último pedaço dos buracos.
    futures::stream::unfold(Some((stream, false, span)), |state| async move {
        let (mut stream, sent, span) = state?;
        loop {
            return match stream.next().await {
                Some(Ok(Output::Chunk(chunk))) => Some((Ok(chunk), Some((stream, true, span)))),
                Some(Ok(Output::Head(_))) => continue,
                Some(Err(error)) => {
                    tracing::error!(%error, "PPR: o resume falhou; os buracos ficam com o fallback");
                    crate::observe::outcome(&span, "error", Some(&error.0));
                    Some((Ok(Bytes::from_static(DOCUMENT_END)), None))
                }
                None if !sent => {
                    crate::observe::outcome(&span, "empty", None);
                    Some((Ok(Bytes::from_static(DOCUMENT_END)), None))
                }
                None => {
                    crate::observe::outcome(&span, "ok", None);
                    None
                }
            };
        }
    })
}

/// Tempo máximo do prerender no aquecimento (o invoke já tem o do isolate).
pub(crate) const WARM_TIMEOUT: Duration = Duration::from_secs(30);

#[cfg(test)]
mod tests {
    use super::*;

    fn page(body: &str, marker: &str, offsets: &[usize]) -> CachedPage {
        let offsets: Vec<String> = offsets.iter().map(usize::to_string).collect();
        CachedPage {
            status: 200,
            headers: vec![
                (MARKER_HEADER.into(), marker.into()),
                (OFFSETS_HEADER.into(), offsets.join(",")),
            ],
            body: Bytes::from(body.to_owned()),
            brotli: None,
            gzip: None,
            etag: String::new(),
            created: Instant::now(),
            revalidate: Duration::from_secs(60),
            query: Vec::new(),
        }
    }

    #[test]
    fn nonce_replaces_every_marker() {
        let html = r#"<script nonce="MMMM">a</script><style nonce="MMMM"></style>"#;
        let offsets: Vec<usize> = html.match_indices("MMMM").map(|(i, _)| i).collect();
        let out = with_nonce(&page(html, "MMMM", &offsets), "n0nce+/=");
        assert_eq!(
            &out[..],
            br#"<script nonce="n0nce+/=">a</script><style nonce="n0nce+/="></style>"#
        );
        // Sem CSP: o marcador some.
        let out = with_nonce(&page(html, "MMMM", &offsets), "");
        assert_eq!(
            &out[..],
            br#"<script nonce="">a</script><style nonce=""></style>"#
        );
    }

    #[test]
    fn directive_only_with_prefix() {
        let mut headers = vec![("x-oxact-cache".to_owned(), "60;t;".to_owned())];
        assert!(take_directive(&mut headers).is_none(), "ISR não é PPR");
        assert_eq!(headers.len(), 1);
        let mut headers = vec![("x-oxact-cache".to_owned(), "ppr;30;a,b;page".to_owned())];
        let d = take_directive(&mut headers).unwrap();
        assert!(headers.is_empty());
        assert_eq!(d.revalidate, Duration::from_secs(30));
        assert_eq!(d.tags, ["a", "b"]);
        assert_eq!(&*d.query, ["page"]);
    }
}
