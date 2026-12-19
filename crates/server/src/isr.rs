//! ISR: páginas com `cache = { revalidate, tags, query }` no `page.server.ts`
//! são guardadas inteiras e servidas do cache. Velhas são servidas enquanto uma
//! única renderização em segundo plano as substitui.
//!
//! A chave do cache é o caminho mais os parâmetros de query que a rota listou
//! em `query` (nenhum, por padrão). `?x=1`, `?x=2`… caem na mesma entrada em
//! vez de encher o cache, e a página é renderizada com a URL canônica: o que
//! está fora da lista nunca chega ao loader de uma rota com cache.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use bytes::{Bytes, BytesMut};
use oxact_runtime::cache::{Cache, CachedPage};
use oxact_runtime::{Output, RenderInput, ResponseHead};
use tokio::sync::Notify;

use crate::{App, apply_head};

/// Páginas maiores que isso não são guardadas.
const MAX_PAGE_BYTES: usize = 5 * 1024 * 1024;
const DIRECTIVE_HEADER: &str = "x-oxact-cache";

#[derive(Debug, Clone)]
pub(crate) struct Directive {
    pub(crate) revalidate: Duration,
    pub(crate) tags: Vec<String>,
    /// Parâmetros de query que fazem parte da chave.
    pub(crate) query: Arc<[String]>,
}

/// Remove a diretiva interna dos headers (`60;tag1,tag2;page,sort`) e a
/// interpreta. O último campo (a query) é opcional.
pub(crate) fn take_directive(headers: &mut Vec<(String, String)>) -> Option<Directive> {
    let index = headers
        .iter()
        .position(|(name, _)| name == DIRECTIVE_HEADER)?;
    let (_, value) = headers.remove(index);
    // A diretiva interna nunca autoriza compartilhar uma resposta privada.
    if headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("set-cookie")
            || (name.eq_ignore_ascii_case("cache-control")
                && value.split(',').any(|part| {
                    let key = part.split('=').next().unwrap_or_default().trim();
                    ["private", "no-store", "no-cache"]
                        .iter()
                        .any(|v| key.eq_ignore_ascii_case(v))
                }))
    }) {
        return None;
    }
    let (seconds, rest) = value.split_once(';').unwrap_or((&value, ""));
    let (tags, query) = rest.rsplit_once(';').unwrap_or((rest, ""));
    let revalidate =
        Duration::try_from_secs_f64(seconds.trim().parse::<f64>().ok()?.clamp(0.0, 31_536_000.0))
            .ok()?;
    let tags = tags
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty() && t.len() <= 256)
        .map(str::to_owned)
        .collect();
    let query = query
        .split(',')
        .map(str::trim)
        .filter(|q| !q.is_empty() && q.len() <= 256)
        .map(str::to_owned)
        .collect();
    Some(Directive {
        revalidate,
        tags,
        query,
    })
}

/// A URL que identifica a página no cache: o caminho e, dos parâmetros de
/// query, só os de `allow`, ordenados pelo nome (`?b=1&a=2` e `?a=2&b=1` são a
/// mesma página). Valores repetidos de um nome mantêm a ordem original.
pub(crate) fn canonical_url(url: &str, allow: &[String]) -> String {
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    if allow.is_empty() || query.is_empty() {
        return path.to_owned();
    }
    fn name(pair: &str) -> &str {
        pair.split_once('=').map_or(pair, |(name, _)| name)
    }
    let mut kept: Vec<&str> = query
        .split('&')
        .filter(|pair| {
            let name = name(pair);
            !name.is_empty() && allow.iter().any(|allowed| allowed == name)
        })
        .collect();
    if kept.is_empty() {
        return path.to_owned();
    }
    kept.sort_by(|a, b| name(a).cmp(name(b)));
    format!("{path}?{}", kept.join("&"))
}

/// Quantos caminhos cacheáveis lembrar (os menos usados saem primeiro).
const KNOWN_PATHS: u64 = 50_000;

pub(crate) struct Isr {
    /// Caminhos que já pediram cache, com a lista de parâmetros de query da
    /// chave. Toda requisição consulta isto antes do cache de páginas: sem
    /// lock (é concorrente) e sem alocar, os caminhos que nunca pediram ISR
    /// saem logo. Uma página só entra no cache depois de o caminho entrar aqui.
    known: moka::sync::Cache<String, Arc<[String]>>,
    /// Renderizações em andamento por URL; quem chega depois espera.
    rendering: Mutex<HashMap<String, Arc<Notify>>>,
    refreshing: Mutex<HashSet<String>>,
}

impl Default for Isr {
    fn default() -> Self {
        Self {
            known: moka::sync::Cache::new(KNOWN_PATHS),
            rendering: Mutex::default(),
            refreshing: Mutex::default(),
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Isr {
    /// A chave de cache da URL, se o caminho já pediu ISR.
    pub(crate) fn canonical(&self, url: &str) -> Option<String> {
        let path = url.split_once('?').map_or(url, |(path, _)| path);
        let allow = self.known.get(path)?;
        Some(canonical_url(url, &allow))
    }

    /// `url` é a chave (`canonical`). `Ok`: resposta do cache. `Err`: é
    /// preciso renderizar; se vier um guard, esta requisição é a dona da
    /// renderização e as concorrentes esperam por ela (coalescência) até o
    /// guard ser descartado.
    pub(crate) async fn lookup(
        &self,
        app: &Arc<App>,
        url: &str,
        request: &HeaderMap,
    ) -> Result<Response, Option<RenderGuard>> {
        let cache = app.pool.cache();
        // Memória primeiro; com Redis ou disco, o L2 cobre a falta (outra
        // réplica renderizou, ou a página voltou do disco).
        let page = match cache.get_page(url) {
            Some(page) => Some(page),
            None if cache.tiered_reads() => cache.load_page(url).await,
            None => None,
        };
        if let Some(page) = page {
            let state = if page.is_fresh() {
                "HIT"
            } else {
                self.refresh(app, url);
                "STALE"
            };
            return Ok(cached_response(&page, state, request));
        }
        let notify = {
            let mut rendering = lock(&self.rendering);
            match rendering.get(url) {
                Some(notify) => Arc::clone(notify),
                None => {
                    rendering.insert(url.to_owned(), Arc::new(Notify::new()));
                    return Err(Some(RenderGuard {
                        app: Arc::clone(app),
                        url: url.to_owned(),
                    }));
                }
            }
        };
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if let Some(page) = cache.get_page(url) {
            return Ok(cached_response(&page, "HIT", request));
        }
        let _ = tokio::time::timeout(Duration::from_secs(10), notified).await;
        // Se a dona não guardou nada (erro, página sem cache), renderiza.
        cache
            .get_page(url)
            .map(|page| cached_response(&page, "HIT", request))
            .ok_or(None)
    }

    /// Começa a copiar a página para o cache. `url` é a da requisição e
    /// `rendered`, a que o React viu. Na primeira vez que o caminho pede cache,
    /// as duas podem diferir (a lista da query ainda era desconhecida): a
    /// página não é guardada, e as próximas requisições já usam a URL canônica.
    pub(crate) fn start_capture(
        &self,
        app: &Arc<App>,
        url: &str,
        rendered: &str,
        directive: Directive,
        head: &ResponseHead,
    ) -> Option<Capture> {
        let path = url.split_once('?').map_or(url, |(path, _)| path);
        let cache = app.pool.cache();
        // Rota nova (ou com outra lista de query): o L2 e as outras réplicas
        // ficam sabendo, para consultarem o cache dela também.
        if cache.tiered_reads() && self.known.get(path).is_none_or(|q| q != directive.query) {
            cache.remember_route(path, &directive.query);
        }
        self.known
            .insert(path.to_owned(), Arc::clone(&directive.query));
        let key = canonical_url(url, &directive.query);
        if key != rendered {
            return None;
        }
        Some(Capture {
            cache: Arc::clone(app.pool.cache()),
            url: key,
            directive,
            status: head.status,
            headers: head.headers.clone(),
            body: Some(BytesMut::new()),
        })
    }

    /// Uma rota com ISR que veio do L2 (boot) ou de outra réplica.
    pub(crate) fn learn(&self, path: String, query: Vec<String>) {
        self.known.insert(path, query.into());
    }

    /// Põe no cache uma página pronta (SSG, no boot) e registra o caminho.
    ///
    /// Precedência: uma página da mesma URL que já está na memória (voltou
    /// do disco, do mesmo build) é mais nova que a do build e fica. A do SSG
    /// entra só na memória desta instância: no Redis, não sobrescreve o que
    /// outra réplica já renderizou.
    pub(crate) fn seed(
        &self,
        cache: &Cache,
        url: &str,
        query: Arc<[String]>,
        page: CachedPage,
        tags: &[String],
    ) {
        let path = url.split_once('?').map_or(url, |(path, _)| path);
        self.known.insert(path.to_owned(), query);
        if cache.get_page(url).is_none() {
            cache.seed_page(url, page, tags);
        }
    }

    fn done(&self, url: &str) {
        if let Some(notify) = lock(&self.rendering).remove(url) {
            notify.notify_waiters();
        }
    }

    /// Uma regeneração por URL por vez, em segundo plano.
    fn refresh(&self, app: &Arc<App>, url: &str) {
        if !lock(&self.refreshing).insert(url.to_owned()) {
            return;
        }
        let app = Arc::clone(app);
        let url = url.to_owned();
        tokio::spawn(async move {
            if let Err(error) = regenerate(&app, &url).await {
                tracing::warn!(%url, %error, "ISR: regeneração falhou; a versão velha continua");
            }
            if let Some(isr) = app.isr.as_ref() {
                lock(&isr.refreshing).remove(&url);
            }
        });
    }
}

async fn regenerate(app: &Arc<App>, url: &str) -> Result<(), String> {
    // Entrada de Flight (modo RSC, ADR-0014): a mesma página, só o Flight.
    let flight = url.strip_prefix(crate::FLIGHT_PREFIX);
    let csp = if flight.is_some() {
        None
    } else {
        app.headers.csp()
    };
    let input = RenderInput {
        url: flight.unwrap_or(url).to_owned(),
        kind: flight.map(|_| "flight"),
        bootstrap_modules: app.bootstrap_modules.clone(),
        session: None,
        nonce: csp.as_ref().map(|(nonce, _)| nonce.clone()),
        ..Default::default()
    };
    let mut stream = app.pool.render(input).await.map_err(|e| e.to_string())?;
    let mut head = ResponseHead {
        status: 200,
        headers: Vec::new(),
    };
    let mut body = BytesMut::new();
    while let Some(output) = stream.next().await {
        match output.map_err(|e| e.0)? {
            Output::Head(h) => head = h,
            Output::Chunk(chunk) => {
                if !append_chunk(&mut body, &chunk) {
                    return Err("página maior que o limite de ISR".into());
                }
            }
        }
    }
    if flight.is_some() {
        head.headers
            .push(("content-type".to_owned(), crate::FLIGHT_TYPE.to_owned()));
    }
    let Some(directive) = take_directive(&mut head.headers) else {
        // A página deixou de pedir cache.
        return Ok(());
    };
    // O HTML guardado leva o nonce desta renderização: a CSP vai junto.
    if let Some((_, csp)) = csp {
        head.headers.push(csp);
    }
    if head.status == 200 {
        store(
            app.pool.cache(),
            url,
            &directive,
            head.status,
            head.headers,
            body.freeze(),
        );
    }
    Ok(())
}

fn store(
    cache: &Cache,
    url: &str,
    directive: &Directive,
    status: u16,
    headers: Vec<(String, String)>,
    body: Bytes,
) {
    // Comprime uma vez ao guardar (qualidade rápida): todo HIT sai comprimido.
    let (brotli, gzip) = oxact_bundle::compress(&body, "text/html", 5);
    let etag = oxact_bundle::etag(&body);
    cache.set_page(
        url,
        CachedPage {
            status,
            headers,
            body,
            brotli: brotli.map(Bytes::from),
            gzip: gzip.map(Bytes::from),
            etag,
            created: Instant::now(),
            revalidate: directive.revalidate,
            query: directive.query.to_vec(),
        },
        &directive.tags,
    );
}

fn cached_response(page: &CachedPage, state: &'static str, request: &HeaderMap) -> Response {
    let text = |name| {
        request
            .get(name)
            .and_then(|v: &HeaderValue| v.to_str().ok())
            .unwrap_or("")
    };
    let asset = oxact_bundle::Asset {
        path: String::new(),
        content_type: "text/html; charset=utf-8",
        identity: page.body.clone(),
        brotli: page.brotli.clone(),
        gzip: page.gzip.clone(),
    };
    let (body, encoding) = oxact_bundle::negotiate(&asset, text(header::ACCEPT_ENCODING));
    let etag = oxact_bundle::variant_etag(&page.etag, encoding);
    // A cópia do navegador ou da CDN ainda vale: 304 sem corpo.
    let not_modified = oxact_bundle::etag_matches(text(header::IF_NONE_MATCH), &etag);
    let mut response = if not_modified {
        Response::new(Body::empty())
    } else {
        Response::new(Body::from(body.clone()))
    };
    apply_head(&mut response, page.status, &page.headers);
    if not_modified {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        response.headers_mut().remove(header::CONTENT_TYPE);
    }
    let headers = response.headers_mut();
    headers.insert(DIRECTIVE_HEADER, HeaderValue::from_static(state));
    if let Ok(etag) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, etag);
    }
    if let Some(encoding) = encoding.filter(|_| !not_modified) {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
    }
    if asset.brotli.is_some() || asset.gzip.is_some() {
        headers.append(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    response
}

/// Enquanto existir, a renderização da URL está em andamento.
pub(crate) struct RenderGuard {
    app: Arc<App>,
    url: String,
}

impl Drop for RenderGuard {
    fn drop(&mut self) {
        // Terminou, falhou ou o cliente desconectou: libera quem espera.
        if let Some(isr) = self.app.isr.as_ref() {
            isr.done(&self.url);
        }
    }
}

/// Cópia do HTML enquanto ele é enviado ao cliente.
pub(crate) struct Capture {
    cache: Arc<Cache>,
    url: String,
    directive: Directive,
    status: u16,
    headers: Vec<(String, String)>,
    body: Option<BytesMut>,
}

fn append_chunk(body: &mut BytesMut, chunk: &[u8]) -> bool {
    if chunk.len() > MAX_PAGE_BYTES.saturating_sub(body.len()) {
        return false;
    }
    body.extend_from_slice(chunk);
    true
}

impl Capture {
    /// A chave da página no cache.
    pub(crate) fn url(&self) -> &str {
        &self.url
    }

    pub(crate) fn push(&mut self, chunk: &Bytes) {
        if let Some(body) = self.body.as_mut()
            && !append_chunk(body, chunk)
        {
            self.body = None;
        }
    }

    pub(crate) fn finish(mut self) {
        if let Some(body) = self.body.take() {
            self.complete(body.freeze());
        }
    }

    pub(crate) fn complete(self, body: Bytes) {
        if body.len() <= MAX_PAGE_BYTES {
            store(
                &self.cache,
                &self.url,
                &self.directive,
                self.status,
                self.headers,
                body,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allow(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| (*n).to_owned()).collect()
    }

    #[test]
    fn shared_cache_respects_response_privacy() {
        for (name, value) in [
            ("Set-Cookie", "session=example"),
            ("Cache-Control", "max-age=0, Private"),
            ("cache-control", "NO-STORE"),
            ("cache-control", "no-cache"),
        ] {
            let mut headers = vec![
                (name.into(), value.into()),
                (DIRECTIVE_HEADER.into(), "60".into()),
            ];
            assert!(take_directive(&mut headers).is_none());
            assert_eq!(headers, [(name.to_owned(), value.to_owned())]);
        }
        let mut public = vec![
            (
                "cache-control".into(),
                "public, max-age=0, s-maxage=60".into(),
            ),
            (DIRECTIVE_HEADER.into(), "60".into()),
        ];
        assert!(take_directive(&mut public).is_some());
    }

    #[test]
    fn capture_and_refresh_stop_before_exceeding_the_limit() {
        let mut body = BytesMut::zeroed(MAX_PAGE_BYTES - 1);
        assert!(append_chunk(&mut body, b"a"));
        assert!(!append_chunk(&mut body, b"b"));
        assert_eq!(body.len(), MAX_PAGE_BYTES);
    }

    #[test]
    fn query_is_ignored_unless_allowed() {
        assert_eq!(canonical_url("/blog?x=1", &[]), "/blog");
        assert_eq!(canonical_url("/blog?x=1&y=2", &allow(&["page"])), "/blog");
        assert_eq!(
            canonical_url("/blog?x=1&page=2", &allow(&["page"])),
            "/blog?page=2"
        );
        assert_eq!(
            canonical_url("/blog?sort=a&page=2&x=1", &allow(&["page", "sort"])),
            "/blog?page=2&sort=a",
            "ordenado pelo nome"
        );
        assert_eq!(
            canonical_url("/blog?tag=b&tag=a", &allow(&["tag"])),
            "/blog?tag=b&tag=a",
            "valores repetidos mantêm a ordem"
        );
        assert_eq!(canonical_url("/blog?", &allow(&["page"])), "/blog");
        assert_eq!(canonical_url("/blog?page", &allow(&["page"])), "/blog?page");
    }

    #[test]
    fn directive_with_and_without_query() {
        let mut headers = vec![(DIRECTIVE_HEADER.to_owned(), "60;a,b;page,sort".to_owned())];
        let d = take_directive(&mut headers).unwrap();
        assert!(headers.is_empty());
        assert_eq!(d.revalidate, Duration::from_secs(60));
        assert_eq!(d.tags, ["a", "b"]);
        assert_eq!(&*d.query, ["page", "sort"]);

        let mut old = vec![(DIRECTIVE_HEADER.to_owned(), "5;a".to_owned())];
        let d = take_directive(&mut old).unwrap();
        assert_eq!(
            (d.tags.as_slice(), d.query.len()),
            (&["a".to_owned()][..], 0)
        );
    }
}
