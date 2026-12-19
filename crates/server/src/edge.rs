//! O caminho de cada requisição antes do SSR (Fase 11).
//!
//! Na ordem: barra final e `redirects` da config, `rewrites.beforeFiles`,
//! arquivos estáticos (e `public/` no dev), o i18n (`i18n.rs`: redirect para o
//! prefixo ou rewrite para o locale), `app/proxy.ts` (só nos caminhos do
//! `matcher`, com e sem o prefixo do locale), `rewrites.afterFiles`, a rota (route handler, arquivo de
//! metadata ou página, com a policy checada aqui) e `rewrites.fallback`. Os
//! `headers` da config entram em toda resposta.
//!
//! Tudo em Rust: só o proxy e a rota rodam JS. Um app sem config, sem proxy,
//! sem route handlers e sem policies nem passa por aqui (`Edge::active`).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use oxact_runtime::{COOKIES_HEADER, Output, RenderInput, ResponseHead};
use oxact_security::cookie::CookieSpec;
use oxact_security::{Denied, Policy, Quota, Session};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::App;
use crate::config::{AppConfig, Captures, Matcher, RequestView, substitute};

/// Corpo padrão de um route handler.
const DEFAULT_BODY_LIMIT: usize = 1024 * 1024;
/// `maxDuration` máximo de um route handler (SSE): uma hora.
const MAX_DURATION: Duration = Duration::from_secs(3600);
/// Corpo máximo da resposta direta do proxy.
const MAX_PROXY_BODY: usize = 1024 * 1024;

// ---------------------------------------------------------------------------
// Manifest de rotas (vem do JS, `oxact:manifest`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Segment {
    Static {
        value: String,
    },
    Dynamic {
        /// O nome do parâmetro (o i18n procura o de raiz, `[lang]`).
        #[serde(default)]
        name: String,
    },
    Catchall {
        optional: bool,
        #[serde(default)]
        name: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RouteKind {
    Page,
    Route,
    File,
}

/// Policy de um layout, `page.server.ts` ou `route.ts`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct RoutePolicy {
    #[serde(flatten)]
    policy: Policy,
    /// Sem sessão: redireciona (ex.: `/entrar`) em vez de 401.
    redirect: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RouteEntry {
    segments: Vec<Segment>,
    kind: RouteKind,
    #[serde(default)]
    policies: Vec<RoutePolicy>,
    methods: Option<Vec<String>>,
    body_limit: Option<u64>,
    rate_limit: Option<Quota>,
    #[serde(default)]
    csrf: bool,
    max_duration: Option<f64>,
    /// `export const WEBSOCKET` no `route.ts` (Fase 15).
    websocket: Option<crate::ws::WsOptions>,
    /// Calculado: o caminho de exibição, para o rate limit.
    #[serde(skip)]
    key: String,
    /// Calculado: o padrão da rota (`/tarefas/[id]`), para o `http.route`.
    #[serde(skip)]
    route: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawMatcher {
    Source(String),
    Rule {
        source: String,
        has: Option<Value>,
        missing: Option<Value>,
    },
}

#[derive(Debug, Deserialize)]
struct RawProxy {
    #[serde(default)]
    matcher: Vec<RawMatcher>,
}

#[derive(Debug, Deserialize)]
struct RawManifest {
    #[serde(default)]
    routes: Vec<RouteEntry>,
    proxy: Option<RawProxy>,
}

/// Rotas do app como o Rust as enxerga.
#[derive(Debug, Default)]
pub(crate) struct RouteManifest {
    routes: Vec<RouteEntry>,
    /// `Some`: existe `app/proxy.ts`. Lista vazia: todos os caminhos.
    proxy: Option<Vec<Matcher>>,
    /// Alguma rota precisa do Rust (route handler, arquivo ou policy)?
    needs_routing: bool,
}

/// Uma rota que casou.
pub(crate) struct Matched<'a> {
    entry: &'a RouteEntry,
}

impl RouteManifest {
    pub(crate) fn from_value(value: Value) -> anyhow::Result<Self> {
        let raw: RawManifest = serde_json::from_value(value)?;
        let mut routes = raw.routes;
        for route in &mut routes {
            route.key = route
                .segments
                .iter()
                .map(|s| match s {
                    Segment::Static { value } => value.clone(),
                    Segment::Dynamic { .. } => "[]".into(),
                    Segment::Catchall { .. } => "[...]".into(),
                })
                .collect::<Vec<_>>()
                .join("/");
            let parts: Vec<String> = route
                .segments
                .iter()
                .map(|s| match s {
                    Segment::Static { value } => value.clone(),
                    Segment::Dynamic { name } => format!("[{name}]"),
                    Segment::Catchall {
                        optional: false,
                        name,
                    } => format!("[...{name}]"),
                    Segment::Catchall {
                        optional: true,
                        name,
                    } => format!("[[...{name}]]"),
                })
                .collect();
            route.route = format!("/{}", parts.join("/"));
        }
        let proxy = raw
            .proxy
            .map(|proxy| {
                proxy
                    .matcher
                    .into_iter()
                    .map(|m| {
                        let (source, has, missing) = match m {
                            RawMatcher::Source(source) => (source, None, None),
                            RawMatcher::Rule { source, has, missing } => (source, has, missing),
                        };
                        let text = json!({ "source": source, "destination": "/", "has": has, "missing": missing });
                        let config = AppConfig::from_json(&json!({ "rewrites": { "afterFiles": [text] } }).to_string())
                            .map_err(|e| anyhow::anyhow!("matcher do proxy {source:?}: {e:#}"))?;
                        Ok(config.after_files.into_iter().next().expect("uma regra").matcher)
                    })
                    .collect::<anyhow::Result<Vec<_>>>()
            })
            .transpose()?;
        let needs_routing = routes
            .iter()
            .any(|r| r.kind != RouteKind::Page || !r.policies.is_empty());
        Ok(Self {
            routes,
            proxy,
            needs_routing,
        })
    }

    /// i18n: o caminho (sem locale) é de `[lang]`? Sem rota nenhuma, também
    /// (o 404 sai já no locale certo).
    pub(crate) fn localized(&self, path: &str, param: &str) -> bool {
        self.find(path).is_none_or(|Matched { entry }| {
            matches!(entry.segments.first(), Some(Segment::Dynamic { name }) if name == param)
        })
    }

    /// Como [`Self::localized`], com as rewrites da config: um caminho sem
    /// rota que uma rewrite `afterFiles` ou `fallback` atende não é de
    /// `[lang]` (segue sem o prefixo do locale). A rewrite define essa URL,
    /// como no Next, em que o middleware de idioma casa só as páginas
    /// traduzidas e a rewrite do `next.config` vale para o caminho como está.
    pub(crate) fn localized_with_rewrites(
        &self,
        config: &AppConfig,
        param: &str,
        path: &str,
        query: Option<&str>,
        headers: &HeaderMap,
    ) -> bool {
        if !self.localized(path, param) {
            return false;
        }
        if self.find(path).is_some() {
            return true;
        }
        let view = RequestView {
            path,
            query,
            headers,
        };
        first_rewrite(&config.after_files, &view).is_none()
            && first_rewrite(&config.fallback, &view).is_none()
    }

    /// A primeira rota que casa, na ordem do plugin (a mesma do JS).
    fn find(&self, path: &str) -> Option<Matched<'_>> {
        let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
        let decoded: Vec<Option<String>> = parts.iter().map(|p| percent_decode(p)).collect();
        self.routes
            .iter()
            .find(|route| matches_segments(&route.segments, &decoded))
            .map(|entry| Matched { entry })
    }
}

fn matches_segments(segments: &[Segment], parts: &[Option<String>]) -> bool {
    for (i, segment) in segments.iter().enumerate() {
        match segment {
            Segment::Catchall { optional, .. } => {
                let rest = &parts[i.min(parts.len())..];
                return rest.iter().all(Option::is_some) && (*optional || !rest.is_empty());
            }
            Segment::Static { value } => match parts.get(i) {
                Some(Some(part)) if part == value => {}
                _ => return false,
            },
            Segment::Dynamic { .. } => match parts.get(i) {
                Some(Some(_)) => {}
                _ => return false,
            },
        }
    }
    parts.len() == segments.len()
}

/// `decodeURIComponent`: `None` se a sequência for inválida (o JS lança).
pub(crate) fn percent_decode(text: &str) -> Option<String> {
    if !text.contains('%') {
        return Some(text.to_owned());
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

/// De onde vem a config.
pub(crate) enum ConfigSource {
    Static(Arc<AppConfig>),
    /// Dev: o plugin do Vite serve o JSON e o avalia de novo a cada mudança.
    Dev {
        url: String,
        client: reqwest::Client,
        last: Mutex<Option<(String, Arc<AppConfig>)>>,
    },
}

/// De onde vem o manifest de rotas.
pub(crate) enum ManifestSource {
    Cached(Arc<RouteManifest>),
    /// Dev: o HMR muda as rotas; o isolate é consultado a cada requisição.
    Live,
}

pub(crate) struct Edge {
    pub config: ConfigSource,
    pub manifest: ManifestSource,
    /// Dev: `public/` lido do disco a cada requisição.
    pub public_dir: Option<PathBuf>,
}

impl Default for Edge {
    fn default() -> Self {
        Self {
            config: ConfigSource::Static(Arc::default()),
            manifest: ManifestSource::Cached(Arc::default()),
            public_dir: None,
        }
    }
}

impl Edge {
    /// Produção sem nada a aplicar: a requisição vai direto ao SSR.
    pub(crate) fn active(&self) -> bool {
        let config = match &self.config {
            ConfigSource::Static(config) => config.has_rules(),
            ConfigSource::Dev { .. } => true,
        };
        let manifest = match &self.manifest {
            ManifestSource::Cached(m) => m.needs_routing || m.proxy.is_some(),
            ManifestSource::Live => true,
        };
        config || manifest || self.public_dir.is_some()
    }

    /// A última config lida, sem ir ao Vite (o `serve` acabou de lê-la).
    pub(crate) fn current_config(&self) -> Arc<AppConfig> {
        match &self.config {
            ConfigSource::Static(config) => Arc::clone(config),
            ConfigSource::Dev { last, .. } => last
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .map(|(_, c)| Arc::clone(c))
                .unwrap_or_default(),
        }
    }

    /// O padrão da rota do caminho (`/tarefas/[id]`), se o manifest já foi
    /// carregado (produção). Só com a telemetria ligada.
    pub(crate) fn route_of(&self, path: &str) -> Option<String> {
        match &self.manifest {
            ManifestSource::Cached(manifest) => manifest.find(path).map(|m| m.entry.route.clone()),
            ManifestSource::Live => None,
        }
    }

    /// Como [`Self::route_of`], depois do i18n: `/sobre` com rewrite para
    /// `/pt/sobre` é `/[lang]/sobre`, não `/[lang]` com `lang = "sobre"`.
    pub(crate) fn route_of_request(&self, path: &str, headers: &HeaderMap) -> Option<String> {
        let ManifestSource::Cached(manifest) = &self.manifest else {
            return None;
        };
        let config = self.current_config();
        let Some(i18n) = &config.i18n else {
            return self.route_of(path);
        };
        let (outcome, _) = i18n.decide(path, None, headers, |p| {
            manifest.localized_with_rewrites(&config, &i18n.param, p, None, headers)
        });
        match outcome {
            crate::i18n::Outcome::Rewrite(target) => self.route_of(&target),
            // O redirect responde sem rota.
            crate::i18n::Outcome::Redirect(_) => None,
            crate::i18n::Outcome::Pass => self.route_of(path),
        }
    }

    async fn config(&self) -> Arc<AppConfig> {
        match &self.config {
            ConfigSource::Static(config) => Arc::clone(config),
            ConfigSource::Dev { url, client, last } => {
                let text = match client.get(url).send().await {
                    Ok(response) if response.status().is_success() => {
                        response.text().await.unwrap_or_default()
                    }
                    Ok(response) => {
                        let message = response.text().await.unwrap_or_default();
                        tracing::error!(%message, "oxact.config com erro; usando a última versão boa");
                        String::new()
                    }
                    Err(error) => {
                        tracing::warn!(%error, "config do Vite indisponível");
                        String::new()
                    }
                };
                let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
                if let Some((previous, config)) = last.as_ref()
                    && (text.is_empty() || *previous == text)
                {
                    return Arc::clone(config);
                }
                if text.is_empty() {
                    return Arc::default();
                }
                match AppConfig::from_json(&text) {
                    Ok(config) => {
                        let config = Arc::new(config);
                        *last = Some((text, Arc::clone(&config)));
                        config
                    }
                    Err(error) => {
                        tracing::error!(error = format!("{error:#}"), "oxact.config inválido");
                        last.as_ref()
                            .map(|(_, c)| Arc::clone(c))
                            .unwrap_or_default()
                    }
                }
            }
        }
    }

    async fn manifest(&self, app: &App) -> Arc<RouteManifest> {
        match &self.manifest {
            ManifestSource::Cached(manifest) => Arc::clone(manifest),
            ManifestSource::Live => match load_manifest(&app.pool).await {
                Ok(manifest) => Arc::new(manifest),
                Err(error) => {
                    tracing::error!(error = format!("{error:#}"), "manifest de rotas");
                    Arc::default()
                }
            },
        }
    }
}

/// Lê do código de servidor as rotas, métodos, limites e policies.
pub(crate) async fn load_manifest(
    pool: &oxact_runtime::RenderPool,
) -> anyhow::Result<RouteManifest> {
    let value = pool
        .invoke("oxact:manifest", Value::Null)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    if value.is_null() {
        // Bundle antigo (sem o manifest): nenhuma rota especial.
        return Ok(RouteManifest::default());
    }
    RouteManifest::from_value(value)
}

// ---------------------------------------------------------------------------
// Requisição
// ---------------------------------------------------------------------------

/// Headers que o JS recebe: sem os do transporte e sem o cookie de sessão
/// (o token assinado nunca chega ao código do app).
pub(crate) fn request_headers(headers: &HeaderMap) -> String {
    let mut out = String::new();
    for (name, value) in headers {
        let name = name.as_str();
        if matches!(
            name,
            "connection"
                | "keep-alive"
                | "proxy-authorization"
                | "proxy-connection"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                // Só o Rust os põe (`draft::trusted_headers`): os do cliente saem.
                | crate::draft::DRAFT_HEADER
                | crate::i18n::LOCALE_HEADER
        ) {
            continue;
        }
        let Ok(value) = value.to_str() else { continue };
        let filtered;
        let value = if name == "cookie" {
            filtered = value
                .split(';')
                .map(str::trim)
                .filter(|pair| {
                    pair.split_once('=').is_none_or(|(n, _)| {
                        n != oxact_security::session::COOKIE_NAME
                            && n != oxact_security::draft::COOKIE_NAME
                    })
                })
                .collect::<Vec<_>>()
                .join("; ");
            if filtered.is_empty() {
                continue;
            }
            filtered.as_str()
        } else {
            value
        };
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(name);
        out.push('\n');
        out.push_str(value);
    }
    out
}

/// IP do socket: o que o servidor HTTP passou, ou o do `ConnectInfo` (as
/// requisições que passam pelo `Router` do axum).
pub(crate) fn peer_ip(parts: &Parts, peer: Option<IpAddr>) -> IpAddr {
    peer.or_else(|| {
        parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ConnectInfo(addr)| addr.ip())
    })
    .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
}

/// Completa o destino com a query original (como o Next).
fn with_query(destination: &str, query: Option<&str>) -> String {
    match query.filter(|q| !q.is_empty()) {
        None => destination.to_owned(),
        Some(query) if destination.contains('?') => format!("{destination}&{query}"),
        Some(query) => format!("{destination}?{query}"),
    }
}

fn redirect_response(status: u16, location: &str) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::TEMPORARY_REDIRECT);
    if let Ok(value) = HeaderValue::from_str(location) {
        response.headers_mut().insert(header::LOCATION, value);
    }
    response
}

fn plain(status: StatusCode, message: &'static str) -> Response {
    let mut response = (status, message).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Headers e cookies que entram na resposta final, venha ela de onde vier.
#[derive(Default)]
struct Extra {
    headers: Vec<(HeaderName, HeaderValue)>,
    cookies: Vec<HeaderValue>,
}

impl Extra {
    fn apply(self, mut response: Response) -> Response {
        let headers = response.headers_mut();
        for (name, value) in self.headers {
            headers.insert(name, value);
        }
        for cookie in self.cookies {
            headers.append(header::SET_COOKIE, cookie);
        }
        response
    }

    fn config_headers(&mut self, config: &AppConfig, view: &RequestView<'_>) {
        for rule in &config.headers {
            if let Some(captures) = rule.matcher.matches(view) {
                for (name, value) in &rule.headers {
                    if let Ok(value) = HeaderValue::from_str(&substitute(value, &captures)) {
                        self.headers.push((name.clone(), value));
                    }
                }
            }
        }
    }

    /// Headers e cookies que o JS pediu (proxy). Os do transporte e os
    /// internos ficam de fora.
    fn js_headers(&mut self, pairs: &[(String, String)]) {
        for (name, value) in pairs {
            let lower = name.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "connection"
                    | "content-length"
                    | "keep-alive"
                    | "transfer-encoding"
                    | "upgrade"
                    | "te"
                    | "trailer"
            ) || lower.starts_with("x-oxact-")
            {
                continue;
            }
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(lower.as_bytes()),
                HeaderValue::from_str(value),
            ) {
                self.headers.push((name, value));
            }
        }
    }

    fn js_cookies(&mut self, app: &App, cookies: &Value) {
        let Ok(list) = serde_json::from_value::<Vec<CookieSpec>>(cookies.clone()) else {
            if !cookies.is_null() {
                tracing::warn!("cookies inválidos vindos do JS: ignorados");
            }
            return;
        };
        self.cookies.extend(build_cookies(app, &list));
    }
}

/// `Set-Cookie` de cada cookie do JS, com as regras de segurança do Rust.
fn build_cookies(app: &App, list: &[CookieSpec]) -> Vec<HeaderValue> {
    list.iter()
        .filter_map(|spec| {
            // `draftMode()`: o valor é um token assinado aqui, nunca o do JS.
            if spec.name == oxact_security::draft::COOKIE_NAME {
                return crate::draft::cookie(app, spec);
            }
            match oxact_security::cookie::build(spec, app.security.secure_cookies) {
                Ok(line) => HeaderValue::from_str(&line).ok(),
                Err(error) => {
                    tracing::warn!(%error, "cookie recusado");
                    None
                }
            }
        })
        .collect()
}

/// Checa as policies da rota (todas, da raiz até a rota).
fn check_policies(
    policies: &[RoutePolicy],
    session: Option<&Session>,
) -> Result<(), (Denied, Option<String>)> {
    for policy in policies {
        if let Err(denied) = policy.policy.check(session) {
            let redirect = (denied == Denied::Unauthenticated)
                .then(|| policy.redirect.clone())
                .flatten();
            return Err((denied, redirect));
        }
    }
    Ok(())
}

fn status_of(denied: &Denied) -> u16 {
    match denied {
        Denied::Unauthenticated => 401,
        Denied::Forbidden => 403,
    }
}

/// Resultado do proxy.
enum ProxyOutcome {
    Continue {
        rewrite: Option<String>,
        request_headers: Option<HeaderMap>,
    },
    Respond(Response),
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum ProxyDecision {
    Next {
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(rename = "requestHeaders")]
        request_headers: Option<Vec<(String, String)>>,
        #[serde(default)]
        cookies: Value,
    },
    Rewrite {
        url: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(rename = "requestHeaders")]
        request_headers: Option<Vec<(String, String)>>,
        #[serde(default)]
        cookies: Value,
    },
    Redirect {
        status: u16,
        location: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(default)]
        cookies: Value,
    },
    Respond {
        status: u16,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(default)]
        cookies: Value,
        body: String,
    },
}

/// Caminho local de um destino do proxy (`/x` ou uma URL do mesmo host).
fn local_path(url: &str, headers: &HeaderMap) -> Option<String> {
    if url.starts_with('/') && !url.starts_with("//") {
        return Some(url.to_owned());
    }
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))?;
    let (host, path) = rest
        .find('/')
        .map_or((rest, "/"), |i| (&rest[..i], &rest[i..]));
    let own = headers.get(header::HOST).and_then(|v| v.to_str().ok())?;
    host.eq_ignore_ascii_case(own).then(|| path.to_owned())
}

fn header_map(pairs: &[(String, String)]) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (name, value) in pairs {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.to_ascii_lowercase().as_bytes()),
            HeaderValue::from_str(value),
        ) {
            map.append(name, value);
        }
    }
    map
}

async fn run_proxy(
    app: &Arc<App>,
    url: &str,
    method: &Method,
    headers: &HeaderMap,
    extra: &mut Extra,
    locale: Option<&str>,
) -> ProxyOutcome {
    let flat = crate::draft::trusted_headers(
        request_headers(headers),
        crate::draft::is_draft(app, headers),
        locale,
    );
    let payload = json!({ "url": url, "method": method.as_str(), "headers": flat });
    let span = crate::observe::span("proxy", "proxy");
    let value = match tracing::Instrument::instrument(
        app.pool.invoke("oxact:proxy", payload),
        span.clone(),
    )
    .await
    {
        Ok(value) => value,
        Err(error) => {
            oxact_telemetry::record_error(&span, &error.0);
            tracing::error!(%error, %url, "proxy falhou");
            return ProxyOutcome::Respond(plain(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal Server Error",
            ));
        }
    };
    let decision: ProxyDecision = match serde_json::from_value(value) {
        Ok(decision) => decision,
        Err(error) => {
            tracing::error!(%error, "resposta do proxy inválida");
            return ProxyOutcome::Respond(plain(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal Server Error",
            ));
        }
    };
    match decision {
        ProxyDecision::Next {
            headers: response_headers,
            request_headers,
            cookies,
        } => {
            extra.js_headers(&response_headers);
            extra.js_cookies(app, &cookies);
            ProxyOutcome::Continue {
                rewrite: None,
                request_headers: request_headers
                    .map(|pairs| merge_request_headers(headers, &pairs)),
            }
        }
        ProxyDecision::Rewrite {
            url: target,
            headers: response_headers,
            request_headers,
            cookies,
        } => {
            extra.js_headers(&response_headers);
            extra.js_cookies(app, &cookies);
            let Some(path) = local_path(&target, headers) else {
                tracing::error!(%target, "proxy: rewrite para fora do app não é suportado");
                return ProxyOutcome::Respond(plain(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Internal Server Error",
                ));
            };
            ProxyOutcome::Continue {
                rewrite: Some(path),
                request_headers: request_headers
                    .map(|pairs| merge_request_headers(headers, &pairs)),
            }
        }
        ProxyDecision::Redirect {
            status,
            location,
            headers: response_headers,
            cookies,
        } => {
            extra.js_headers(&response_headers);
            extra.js_cookies(app, &cookies);
            let status = if (300..400).contains(&status) {
                status
            } else {
                307
            };
            ProxyOutcome::Respond(redirect_response(status, &location))
        }
        ProxyDecision::Respond {
            status,
            headers: response_headers,
            cookies,
            body,
        } => {
            extra.js_cookies(app, &cookies);
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(body)
                .unwrap_or_default();
            if bytes.len() > MAX_PROXY_BODY {
                tracing::error!("proxy: resposta direta maior que 1 MiB");
                return ProxyOutcome::Respond(plain(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Internal Server Error",
                ));
            }
            let mut response = Response::new(Body::from(bytes));
            *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
            let mut own = Extra::default();
            own.js_headers(&response_headers);
            response = own.apply(response);
            ProxyOutcome::Respond(response)
        }
    }
}

/// Headers da requisição trocados pelo proxy: os do transporte (e o cookie
/// de sessão) continuam os originais.
fn merge_request_headers(original: &HeaderMap, pairs: &[(String, String)]) -> HeaderMap {
    let mut map = header_map(pairs);
    for name in [
        header::HOST,
        header::COOKIE,
        header::CONTENT_LENGTH,
        header::CONTENT_TYPE,
    ] {
        if !map.contains_key(&name)
            && let Some(value) = original.get(&name)
        {
            map.insert(name, value.clone());
        }
    }
    // O cookie de sessão é do Rust: o que o proxy puser com esse nome sai, e
    // o original (se houver) volta.
    let name = oxact_security::session::COOKIE_NAME;
    let session = original
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(oxact_security::session::cookie_value);
    let mut pairs: Vec<String> = map
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .map(str::trim)
        .filter(|pair| {
            !pair.is_empty() && pair.split_once('=').is_none_or(|(n, _)| n.trim() != name)
        })
        .map(str::to_owned)
        .collect();
    if let Some(session) = session {
        pairs.push(format!("{name}={session}"));
    }
    map.remove(header::COOKIE);
    if !pairs.is_empty()
        && let Ok(value) = HeaderValue::from_str(&pairs.join("; "))
    {
        map.insert(header::COOKIE, value);
    }
    map
}

fn first_rewrite(rules: &[crate::config::Rewrite], view: &RequestView<'_>) -> Option<String> {
    rules.iter().find_map(|rule| {
        rule.matcher.matches(view).map(|captures: Captures| {
            with_query(&substitute(&rule.destination, &captures), view.query)
        })
    })
}

fn split_url(url: &str) -> (String, Option<String>) {
    match url.split_once('?') {
        Some((path, query)) => (path.to_owned(), Some(query.to_owned())),
        None => (url.to_owned(), None),
    }
}

/// Atende uma requisição de página, arquivo ou route handler.
pub(crate) async fn serve(
    app: &Arc<App>,
    mut parts: Parts,
    body: Body,
    peer: Option<IpAddr>,
) -> Response {
    let config = app.edge.config().await;
    let mut extra = Extra::default();
    let original_path = parts.uri.path().to_owned();
    let query = parts.uri.query().map(str::to_owned);
    let view = RequestView {
        path: &original_path,
        query: query.as_deref(),
        headers: &parts.headers,
    };
    extra.config_headers(&config, &view);

    // Barra final, quando a config decide.
    if let Some(trailing) = config.trailing_slash
        && original_path != "/"
        && original_path.ends_with('/') != trailing
        && !original_path.starts_with("/_oxact/")
        && !original_path
            .rsplit('/')
            .next()
            .is_some_and(|last| last.contains('.'))
    {
        let path = if trailing {
            format!("{original_path}/")
        } else {
            original_path.trim_end_matches('/').to_owned()
        };
        let path = if path.is_empty() {
            "/".to_owned()
        } else {
            path
        };
        return extra.apply(redirect_response(308, &with_query(&path, query.as_deref())));
    }

    for rule in &config.redirects {
        if let Some(captures) = rule.matcher.matches(&view) {
            let location = with_query(&substitute(&rule.destination, &captures), query.as_deref());
            return extra.apply(redirect_response(rule.status, &location));
        }
    }

    let mut url = match &query {
        Some(q) => format!("{original_path}?{q}"),
        None => original_path.clone(),
    };
    if let Some(target) = first_rewrite(&config.before_files, &view) {
        url = target;
    }
    let (mut path, mut current_query) = split_url(&url);

    // Arquivos estáticos (o build) e, no dev, `public/`.
    if parts.method == Method::GET || parts.method == Method::HEAD {
        if let Some((asset, etag)) = app.static_files.lookup(&path) {
            return extra.apply(crate::serve_asset(asset, etag, &parts.headers));
        }
        if let Some(dir) = &app.edge.public_dir
            && let Some(response) = public_file(dir, &path).await
        {
            return extra.apply(response);
        }
    }
    // Rate limit global (os estáticos não contam). Sem `peer`, a requisição
    // veio pelo `Router`, que já conferiu (`http.rs`).
    if let Some(peer) = peer
        && app.rate_limited(peer, &parts.headers)
    {
        return extra.apply(crate::too_many_requests());
    }

    let manifest = app.edge.manifest(app).await;
    let mut headers = parts.headers.clone();

    // i18n: o caminho ganha o locale (redirect ou rewrite) antes do proxy, que
    // vê sempre o caminho interno (com o locale).
    let mut locale = None;
    if let Some(i18n) = &config.i18n {
        let (outcome, source) = i18n.decide(&path, current_query.as_deref(), &parts.headers, |p| {
            manifest.localized_with_rewrites(
                &config,
                &i18n.param,
                p,
                current_query.as_deref(),
                &parts.headers,
            )
        });
        match outcome {
            // Cliente WebSocket não segue redirect: o upgrade vai direto para
            // o caminho do redirect (e, se ele ainda for o de um rewrite do
            // locale padrão, para o interno).
            crate::i18n::Outcome::Redirect(location)
                if location.starts_with('/') && crate::ws::is_upgrade(&parts.headers) =>
            {
                crate::observe::record_i18n("rewrite", source, Some(&location), None);
                let (target, target_query) = split_url(&location);
                let (again, _) =
                    i18n.decide(&target, target_query.as_deref(), &parts.headers, |p| {
                        manifest.localized_with_rewrites(
                            &config,
                            &i18n.param,
                            p,
                            target_query.as_deref(),
                            &parts.headers,
                        )
                    });
                url = match again {
                    crate::i18n::Outcome::Rewrite(internal) => internal,
                    _ => location,
                };
                (path, current_query) = split_url(&url);
            }
            crate::i18n::Outcome::Redirect(location) => {
                crate::observe::record_i18n("redirect", source, Some(&location), None);
                return extra.apply(crate::i18n::redirect(&location));
            }
            crate::i18n::Outcome::Rewrite(target) => {
                crate::observe::record_i18n("rewrite", source, Some(&target), None);
                url = target;
                (path, current_query) = split_url(&url);
            }
            crate::i18n::Outcome::Pass => crate::observe::record_i18n("pass", source, None, None),
        }
        locale = i18n.locale_of(&path).map(str::to_owned);
        crate::observe::record_i18n_locale(locale.as_deref().unwrap_or(&i18n.default_locale));
    }

    // `app/proxy.ts`, só nos caminhos do matcher.
    if let Some(matchers) = &manifest.proxy
        && proxy_applies(
            matchers,
            &config,
            &path,
            current_query.as_deref(),
            &parts.headers,
        )
    {
        match run_proxy(
            app,
            &url,
            &parts.method,
            &parts.headers,
            &mut extra,
            locale.as_deref(),
        )
        .await
        {
            ProxyOutcome::Respond(response) => return extra.apply(response),
            ProxyOutcome::Continue {
                rewrite,
                request_headers,
            } => {
                if let Some(target) = rewrite {
                    url = target;
                    (path, current_query) = split_url(&url);
                }
                if let Some(map) = request_headers {
                    headers = map;
                }
            }
        }
    }

    // `afterFiles`: depois das rotas estáticas, antes das dinâmicas.
    let mut found = manifest.find(&path);
    let is_static = found.as_ref().is_some_and(|m| {
        m.entry
            .segments
            .iter()
            .all(|s| matches!(s, Segment::Static { .. }))
    });
    if !is_static {
        let view = RequestView {
            path: &path,
            query: current_query.as_deref(),
            headers: &headers,
        };
        if let Some(target) = first_rewrite(&config.after_files, &view) {
            url = target;
            (path, current_query) = split_url(&url);
            found = manifest.find(&path);
        }
    }
    if found.is_none() {
        let view = RequestView {
            path: &path,
            query: current_query.as_deref(),
            headers: &headers,
        };
        if let Some(target) = first_rewrite(&config.fallback, &view) {
            url = target;
            (path, _) = split_url(&url);
            found = manifest.find(&path);
        }
    }

    let session = app.security.session(&headers);
    let uri: Uri = url.parse().unwrap_or_else(|_| parts.uri.clone());
    if let Some(Matched { entry }) = &found {
        crate::observe::record_route(&parts.method, &entry.route);
    }
    // Página: GET/HEAD, ou POST de um formulário que o Rust reconhece
    // (forms.rs: `$ACTION_ID_` de uma action conhecida, pelo portão). Qualquer
    // outro corpo (Flight, `text/x-component`...) para aqui, antes de qualquer
    // JS (ADR-0014). Route handlers decidem os próprios métodos.
    let form_post = parts.method == Method::POST && crate::forms::is_form(&headers);
    if !found
        .as_ref()
        .is_some_and(|Matched { entry }| entry.kind != RouteKind::Page)
        && !matches!(parts.method, Method::GET | Method::HEAD)
        && !form_post
    {
        crate::edge::discard_body(body, &headers).await;
        return extra.apply(crate::method_not_allowed());
    }
    let response = match found {
        // WebSocket: a policy da rota antes do upgrade; o resto do portão em `ws`.
        Some(Matched { entry }) if entry.websocket.is_some() && crate::ws::is_upgrade(&headers) => {
            match check_policies(&entry.policies, session.as_ref()) {
                Err((Denied::Unauthenticated, _)) => {
                    plain(StatusCode::UNAUTHORIZED, "Unauthorized")
                }
                Err((Denied::Forbidden, _)) => plain(StatusCode::FORBIDDEN, "Forbidden"),
                Ok(()) => {
                    let ip = app.client_ip(peer_ip(&parts, peer), &parts.headers);
                    let route = crate::ws::WsRoute {
                        options: entry.websocket.as_ref().expect("conferido acima"),
                        key: &entry.key,
                        rate_limit: entry.rate_limit.or(config.route_rate_limit),
                    };
                    let url = uri
                        .path_and_query()
                        .map_or_else(|| uri.path().to_owned(), |pq| pq.as_str().to_owned());
                    // `headers()` no `open`: os do upgrade, com o locale e o
                    // draft que o Rust decidiu (os do cliente saem antes).
                    let js_headers = crate::draft::trusted_headers(
                        request_headers(&headers),
                        crate::draft::is_draft(app, &headers),
                        config
                            .i18n
                            .as_ref()
                            .map(|i18n| i18n.locale_of(uri.path()).unwrap_or(&i18n.default_locale)),
                    );
                    crate::ws::upgrade(
                        app, route, &mut parts, &headers, url, session, ip, js_headers,
                    )
                }
            }
        }
        Some(Matched { entry }) if entry.kind != RouteKind::Page => {
            let span = crate::observe::span("route handler", &entry.route);
            tracing::Instrument::instrument(
                route_handler(
                    app,
                    &config,
                    entry,
                    &parts,
                    &headers,
                    &uri,
                    session.as_ref(),
                    body,
                    peer,
                ),
                span,
            )
            .await
        }
        Some(Matched { entry }) => match check_policies(&entry.policies, session.as_ref()) {
            // Formulário sem JS: a action roda e a página responde 303.
            Ok(()) if form_post => {
                crate::forms::handle(app, &uri, &headers, body, peer_ip(&parts, peer)).await
            }
            Ok(()) => crate::render(app, &uri, &headers).await,
            Err((_, Some(redirect))) => redirect_response(307, &redirect),
            Err((denied, None)) => {
                crate::render_with(
                    app,
                    &uri,
                    &headers,
                    crate::RenderExtra {
                        status: Some(status_of(&denied)),
                        ..Default::default()
                    },
                )
                .await
            }
        },
        // Formulário para um caminho sem rota: o mesmo portão (a action pode
        // existir; o 303 volta para a página, que responde 404).
        None if form_post => {
            crate::forms::handle(app, &uri, &headers, body, peer_ip(&parts, peer)).await
        }
        None => crate::render(app, &uri, &headers).await,
    };
    extra.apply(response)
}

#[allow(clippy::too_many_arguments)]
async fn route_handler(
    app: &Arc<App>,
    config: &AppConfig,
    entry: &RouteEntry,
    parts: &Parts,
    headers: &HeaderMap,
    uri: &Uri,
    session: Option<&Session>,
    body: Body,
    peer: Option<IpAddr>,
) -> Response {
    let method = parts.method.as_str();
    let methods = entry.methods.as_deref().unwrap_or(&[]);
    let allow = methods.join(", ");
    if !methods.iter().any(|m| m == method) {
        let mut response = plain(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed");
        if let Ok(value) = HeaderValue::from_str(&allow) {
            response.headers_mut().insert(header::ALLOW, value);
        }
        return response;
    }
    if let Err((denied, _)) = check_policies(&entry.policies, session) {
        return match denied {
            Denied::Unauthenticated => plain(StatusCode::UNAUTHORIZED, "Unauthorized"),
            Denied::Forbidden => plain(StatusCode::FORBIDDEN, "Forbidden"),
        };
    }
    let unsafe_method = !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS);
    if entry.csrf && unsafe_method {
        let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
        if oxact_security::check_same_origin(get).is_err() {
            return plain(StatusCode::FORBIDDEN, "Forbidden");
        }
    }
    if let Some(quota) = entry.rate_limit.or(config.route_rate_limit) {
        // Os proxies confiáveis são os do `HttpOptions`: os da flag somados
        // aos da config (`AppConfig::apply_server_options`).
        let ip = app.client_ip(peer_ip(parts, peer), &parts.headers);
        if !app
            .security
            .rate
            .check(&format!("route:/{}", entry.key), quota, ip)
        {
            let mut response = plain(StatusCode::TOO_MANY_REQUESTS, "Too Many Requests");
            response.headers_mut().insert(
                header::RETRY_AFTER,
                HeaderValue::from(quota.per_seconds.max(1)),
            );
            return response;
        }
    }
    let limit = entry
        .body_limit
        .map(|n| usize::try_from(n).unwrap_or(usize::MAX))
        .or(config.route_body_limit)
        .unwrap_or(DEFAULT_BODY_LIMIT);
    let request_body = if unsafe_method {
        let declared = headers
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok());
        // Grande demais até para descartar: responde já (o cliente pode ver a
        // conexão fechar antes de terminar de enviar).
        if declared.is_some_and(|len| len > limit && len > DRAIN_LIMIT) {
            return plain(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large");
        }
        match read_body(body, limit).await {
            Some(bytes) => Some(bytes),
            None => return plain(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large"),
        }
    } else {
        None
    };
    let timeout = entry
        .max_duration
        .filter(|s| s.is_finite() && *s > 0.0)
        .map(|s| Duration::from_secs_f64(s).min(MAX_DURATION));
    let url = uri
        .path_and_query()
        .map_or_else(|| uri.path().to_owned(), |pq| pq.as_str().to_owned());
    let input = RenderInput {
        url,
        bootstrap_modules: Vec::new(),
        session: session.map(crate::actions::session_view),
        headers: crate::draft::trusted_headers(
            request_headers(headers),
            crate::draft::is_draft(app, headers),
            config
                .i18n
                .as_ref()
                .map(|i18n| i18n.locale_of(uri.path()).unwrap_or(&i18n.default_locale)),
        ),
        method: Some(method.to_owned()),
        status: None,
        body: request_body,
        timeout,
        // Route handlers não geram HTML: sem CSP, sem nonce.
        nonce: None,
        ..Default::default()
    };
    let accept = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    respond(app, input, accept, parts.method == Method::HEAD).await
}

/// Quanto de um corpo acima do limite é lido e descartado antes do 413.
const DRAIN_LIMIT: usize = 8 * 1024 * 1024;
/// Prazo para descartar esse excedente.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Lê o corpo até `limit`. Acima disso, descarta o resto (até [`DRAIN_LIMIT`]
/// e [`DRAIN_TIMEOUT`]) e devolve `None`: responder 413 com o cliente ainda
/// enviando faria a conexão ser resetada, e ele veria um erro de rede (EPIPE)
/// em vez do 413.
async fn read_body(body: Body, limit: usize) -> Option<Bytes> {
    use futures::StreamExt as _;
    let mut stream = body.into_data_stream();
    let mut buffer = bytes::BytesMut::new();
    let mut total = 0usize;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.ok()?;
        total += chunk.len();
        if total > limit {
            let drain = async {
                while total <= DRAIN_LIMIT {
                    match stream.next().await {
                        Some(Ok(chunk)) => total += chunk.len(),
                        _ => break,
                    }
                }
            };
            let _ = tokio::time::timeout(DRAIN_TIMEOUT, drain).await;
            return None;
        }
        buffer.extend_from_slice(&chunk);
    }
    Some(buffer.freeze())
}

/// Descarta o corpo de uma requisição já recusada, para o cliente ler a
/// resposta em vez de um EPIPE. Nada é guardado nem interpretado: a recusa já
/// foi decidida antes. Só com `Content-Length` conhecido e até
/// [`DRAIN_LIMIT`] (e [`DRAIN_TIMEOUT`]); sem ele, a conexão fecha.
pub(crate) async fn discard_body(body: Body, headers: &HeaderMap) {
    use futures::StreamExt as _;
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok());
    if declared.is_none_or(|len| len > DRAIN_LIMIT) {
        return;
    }
    let mut stream = body.into_data_stream();
    let drain = async {
        let mut total = 0usize;
        while total <= DRAIN_LIMIT {
            match stream.next().await {
                Some(Ok(chunk)) => total += chunk.len(),
                _ => break,
            }
        }
    };
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, drain).await;
}

/// Resposta de um route handler: os headers saem assim que o handler devolve
/// o `Response`, sem esperar o primeiro pedaço (SSE).
/// Vale a pena comprimir? Texto e JSON sim; SSE nunca (cada evento precisa
/// chegar na hora, sem ficar num buffer do compressor).
fn compressible(content_type: &str) -> bool {
    let ct = content_type.trim().to_ascii_lowercase();
    if ct.starts_with("text/event-stream") {
        return false;
    }
    let essence = ct.split(';').next().unwrap_or("").trim();
    essence.starts_with("text/")
        || essence == "application/json"
        || essence.ends_with("+json")
        || essence.ends_with("/javascript")
        || essence == "application/xml"
        || essence.ends_with("+xml")
}

async fn respond(
    app: &Arc<App>,
    input: RenderInput,
    accept_encoding: &str,
    head_request: bool,
) -> Response {
    let mut stream = match app.pool.render(input).await {
        Ok(stream) => stream,
        Err(error) => return crate::internal_error(&error.to_string()),
    };
    let mut pending = crate::ReadyBody::default();
    let mut head = loop {
        match stream.next().await {
            Some(Ok(Output::Head(head))) => break head,
            Some(Ok(Output::Chunk(chunk))) => pending.push(chunk),
            Some(Err(error)) => return crate::internal_error(&error.0),
            None => {
                break ResponseHead {
                    status: 200,
                    headers: Vec::new(),
                };
            }
        }
    };
    let mut complete = stream.is_done();
    while !complete {
        match stream.try_next() {
            Ok(Some(Ok(Output::Chunk(chunk)))) => pending.push(chunk),
            Ok(Some(Ok(Output::Head(_)))) => {}
            Ok(Some(Err(error))) => return crate::internal_error(&error.0),
            Ok(None) => complete = true,
            Err(()) => break,
        }
    }
    let cookies = take_cookies(&mut head.headers);
    let first = pending.join();

    // Compressão, como no HTML: negociada pelo Accept-Encoding, nunca em
    // cima de um corpo que o handler já comprimiu.
    let compression = &app.options.compression;
    let content_type = head
        .headers
        .iter()
        .find(|(name, _)| name == "content-type")
        .map_or("", |(_, value)| value.as_str());
    let negotiable = compression.enabled
        && compressible(content_type)
        && !head
            .headers
            .iter()
            .any(|(name, _)| name == "content-encoding")
        && !head_request
        && !matches!(head.status, 204 | 304);
    let encoding = negotiable
        .then(|| crate::compress::negotiate(accept_encoding))
        .flatten();
    let mut used = None;
    let body = if complete {
        let compressed = encoding
            .filter(|_| first.len() >= compression.min_bytes)
            .and_then(|e| {
                crate::compress::compress_all(e, compression, &first)
                    .inspect_err(|error| tracing::warn!(%error, "compressão falhou"))
                    .ok()
                    .map(|bytes| (e, bytes))
            });
        match compressed {
            Some((e, bytes)) => {
                used = Some(e);
                Body::from(bytes)
            }
            None => Body::from(first),
        }
    } else {
        let stream = route_stream(first, stream);
        match encoding.map(|e| (e, crate::compress::Encoder::new(e, compression))) {
            Some((e, Ok(encoder))) => {
                used = Some(e);
                Body::from_stream(crate::compress::compress_stream(stream, encoder))
            }
            _ => Body::from_stream(stream),
        }
    };
    let mut response = Response::new(body);
    *response.status_mut() =
        StatusCode::from_u16(head.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let out = response.headers_mut();
    for (name, value) in &head.headers {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            out.append(name, value);
        }
    }
    if !out.contains_key(header::CACHE_CONTROL) {
        // Route handlers são dinâmicos: nenhum cache guarda sem o app pedir.
        out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if negotiable {
        out.append(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    if let Some(encoding) = used {
        out.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_static(encoding.header()),
        );
    }
    for cookie in build_cookies(app, &cookies) {
        out.append(header::SET_COOKIE, cookie);
    }
    response
}

fn take_cookies(headers: &mut Vec<(String, String)>) -> Vec<CookieSpec> {
    let Some(index) = headers.iter().position(|(name, _)| name == COOKIES_HEADER) else {
        return Vec::new();
    };
    let (_, json) = headers.remove(index);
    serde_json::from_str(&json).unwrap_or_else(|error| {
        tracing::warn!(%error, "cookies de route handler inválidos");
        Vec::new()
    })
}

fn route_stream(
    first: Bytes,
    stream: oxact_runtime::RenderStream,
) -> impl futures::Stream<Item = Result<Bytes, std::io::Error>> {
    let rest = futures::stream::unfold(stream, |mut stream| async move {
        loop {
            return match stream.next().await {
                Some(Ok(Output::Chunk(chunk))) if chunk.is_empty() => continue,
                Some(Ok(Output::Chunk(chunk))) => Some((Ok(chunk), stream)),
                Some(Ok(Output::Head(_))) => continue,
                Some(Err(error)) => {
                    tracing::error!(%error, "erro durante a resposta do route handler");
                    Some((Err(std::io::Error::other(error.0)), stream))
                }
                None => None,
            };
        }
    });
    let first = (!first.is_empty()).then_some(Ok::<_, std::io::Error>(first));
    futures::StreamExt::chain(futures::stream::iter(first), rest)
}

/// `public/` no dev: lido do disco a cada requisição (sempre atual).
async fn public_file(dir: &std::path::Path, path: &str) -> Option<Response> {
    let decoded = percent_decode(path)?;
    let relative = decoded.trim_start_matches('/');
    if relative.is_empty()
        || relative
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == ".." || part.contains('\\'))
    {
        return None;
    }
    let file = dir.join(relative);
    let canonical = tokio::fs::canonicalize(&file).await.ok()?;
    let root = tokio::fs::canonicalize(dir).await.ok()?;
    if !canonical.starts_with(&root) || !tokio::fs::metadata(&canonical).await.ok()?.is_file() {
        return None;
    }
    let content = tokio::fs::read(&canonical).await.ok()?;
    let content_type = oxact_bundle::content_type(&decoded);
    let mut response = Response::new(Body::from(content));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    Some(response)
}

/// `/_oxact/data` (navegação no cliente): as mesmas regras da página,
/// antes do loader. `Err` é a resposta JSON pronta.
pub(crate) async fn data_gate(
    app: &Arc<App>,
    url: &str,
    headers: &HeaderMap,
) -> Result<(String, String), Value> {
    let (url, map) = navigation_gate(app, url, headers).await?;
    let config = app.edge.current_config();
    let locale = config.i18n.as_ref().map(|i18n| {
        i18n.locale_of(split_url(&url).0.as_str())
            .unwrap_or(&i18n.default_locale)
            .to_owned()
    });
    let flat = crate::draft::trusted_headers(
        request_headers(&map),
        crate::draft::is_draft(app, headers),
        locale.as_deref(),
    );
    Ok((url, flat))
}

/// As regras de uma navegação no cliente (`/_oxact/data` e, no modo RSC,
/// `/_oxact/rsc/...`): redirects, rewrites, proxy e policies, antes de
/// qualquer JS da rota. `Ok` traz os headers como o proxy os deixou.
pub(crate) async fn navigation_gate(
    app: &Arc<App>,
    url: &str,
    headers: &HeaderMap,
) -> Result<(String, HeaderMap), Value> {
    // Página que precisa do documento inteiro (rewrite, resposta do proxy):
    // o cliente navega de verdade.
    let document = || json!({ "status": 409, "document": true });
    let config = app.edge.config().await;
    let (path, query) = split_url(url);
    let view = RequestView {
        path: &path,
        query: query.as_deref(),
        headers,
    };
    for rule in &config.redirects {
        if let Some(captures) = rule.matcher.matches(&view) {
            let location = with_query(&substitute(&rule.destination, &captures), query.as_deref());
            return Err(json!({ "status": rule.status, "redirect": location }));
        }
    }
    if first_rewrite(&config.before_files, &view).is_some() {
        return Err(document());
    }
    let manifest = app.edge.manifest(app).await;
    let mut request_headers_map = headers.clone();
    // i18n: a mesma decisão da página (redirect vira instrução; rewrite segue
    // com o caminho interno).
    let mut url = url.to_owned();
    let mut path = path;
    let mut query = query;
    let mut locale = None;
    if let Some(i18n) = &config.i18n {
        let (outcome, source) = i18n.decide(&path, query.as_deref(), headers, |p| {
            manifest.localized_with_rewrites(&config, &i18n.param, p, query.as_deref(), headers)
        });
        match outcome {
            crate::i18n::Outcome::Redirect(location) => {
                crate::observe::record_i18n("redirect", source, Some(&location), None);
                return Err(json!({ "status": 307, "redirect": location }));
            }
            crate::i18n::Outcome::Rewrite(target) => {
                crate::observe::record_i18n("rewrite", source, Some(&target), None);
                url = target;
                (path, query) = split_url(&url);
            }
            crate::i18n::Outcome::Pass => crate::observe::record_i18n("pass", source, None, None),
        }
        locale = i18n.locale_of(&path).map(str::to_owned);
        crate::observe::record_i18n_locale(locale.as_deref().unwrap_or(&i18n.default_locale));
    }
    let view = RequestView {
        path: &path,
        query: query.as_deref(),
        headers,
    };
    if let Some(matchers) = &manifest.proxy
        && proxy_applies(matchers, &config, &path, query.as_deref(), headers)
    {
        let mut extra = Extra::default();
        match run_proxy(
            app,
            &url,
            &Method::GET,
            headers,
            &mut extra,
            locale.as_deref(),
        )
        .await
        {
            ProxyOutcome::Respond(response) => {
                let status = response.status();
                if status.is_redirection()
                    && let Some(location) = response
                        .headers()
                        .get(header::LOCATION)
                        .and_then(|v| v.to_str().ok())
                {
                    return Err(json!({ "status": status.as_u16(), "redirect": location }));
                }
                return Err(document());
            }
            ProxyOutcome::Continue {
                rewrite: Some(_), ..
            } => return Err(document()),
            ProxyOutcome::Continue {
                rewrite: None,
                request_headers,
            } => {
                if let Some(map) = request_headers {
                    request_headers_map = map;
                }
            }
        }
    }
    let found = manifest.find(&path);
    let is_static = found.as_ref().is_some_and(|m| {
        m.entry
            .segments
            .iter()
            .all(|s| matches!(s, Segment::Static { .. }))
    });
    if (!is_static && first_rewrite(&config.after_files, &view).is_some())
        || (found.is_none() && first_rewrite(&config.fallback, &view).is_some())
    {
        return Err(document());
    }
    if let Some(Matched { entry }) = &found {
        if entry.kind != RouteKind::Page {
            return Err(document());
        }
        let session = app.security.session(headers);
        if let Err((denied, redirect)) = check_policies(&entry.policies, session.as_ref()) {
            return Err(match redirect {
                Some(location) => json!({ "status": 307, "redirect": location }),
                // `url`: o caminho interno, para a página especial (rsc.rs).
                None => json!({ "status": status_of(&denied), "url": url }),
            });
        }
    }
    Ok((url, request_headers_map))
}

/// O proxy roda neste caminho? Com i18n, o matcher é conferido também sem o
/// prefixo do locale: `/admin/:path*` vale para `/pt/admin` (nenhum caminho
/// pula o proxy por causa do locale, o CVE-2026-64642 do Next).
fn proxy_applies(
    matchers: &[Matcher],
    config: &AppConfig,
    path: &str,
    query: Option<&str>,
    headers: &HeaderMap,
) -> bool {
    if matchers.is_empty() {
        return true;
    }
    let matches = |path: &str| {
        let view = RequestView {
            path,
            query,
            headers,
        };
        matchers.iter().any(|m| m.matches(&view).is_some())
    };
    if matches(path) {
        return true;
    }
    let Some(locale) = config.i18n.as_ref().and_then(|i18n| i18n.locale_of(path)) else {
        return false;
    };
    let bare = &path[1 + locale.len()..];
    matches(if bare.is_empty() { "/" } else { bare })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(json: Value) -> RouteManifest {
        RouteManifest::from_value(json).unwrap()
    }

    #[test]
    fn matches_like_the_js_router() {
        let m = manifest(json!({ "routes": [
            { "segments": [{ "type": "static", "value": "api" }, { "type": "static", "value": "eco" }], "kind": "route", "methods": ["GET"] },
            { "segments": [{ "type": "static", "value": "docs" }, { "type": "catchall", "name": "slug", "optional": false }], "kind": "page" },
            { "segments": [{ "type": "static", "value": "loja" }, { "type": "catchall", "name": "x", "optional": true }], "kind": "page" },
            { "segments": [{ "type": "dynamic", "name": "id" }], "kind": "page" },
            { "segments": [], "kind": "page" }
        ], "proxy": null }));
        let kind = |path: &str| m.find(path).map(|found| found.entry.key.clone());
        assert_eq!(kind("/api/eco"), Some("api/eco".into()));
        assert_eq!(kind("/api/eco/"), Some("api/eco".into()));
        // O catch-all obrigatório não casa `/docs`; a rota dinâmica sim.
        assert_eq!(kind("/docs"), Some("[]".into()));
        assert_eq!(kind("/docs/a/b"), Some("docs/[...]".into()));
        assert_eq!(kind("/loja"), Some("loja/[...]".into()));
        assert_eq!(kind("/x%20y"), Some("[]".into()));
        assert_eq!(kind("/%E0%A4%A"), None, "escape inválido não casa");
        assert_eq!(kind("/"), Some(String::new()));
        assert!(m.needs_routing);
        assert!(m.proxy.is_none());
    }

    #[test]
    fn filters_request_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("accept-language", "pt-BR".parse().unwrap());
        headers.insert("connection", "keep-alive".parse().unwrap());
        headers.insert(
            "cookie",
            "tema=escuro; rr_session=segredo; b=2".parse().unwrap(),
        );
        let flat = request_headers(&headers);
        assert!(flat.contains("accept-language\npt-BR"));
        assert!(flat.contains("cookie\ntema=escuro; b=2"));
        assert!(!flat.contains("segredo"));
        assert!(!flat.contains("keep-alive"));
    }

    #[test]
    fn internal_headers_only_come_from_rust() {
        let mut headers = HeaderMap::new();
        headers.insert("x-oxact-draft", "1".parse().unwrap());
        headers.insert("x-oxact-locale", "en".parse().unwrap());
        headers.insert("cookie", "rr_draft=1.abc; a=1".parse().unwrap());
        let flat = request_headers(&headers);
        assert!(!flat.contains("x-oxact-draft"), "{flat}");
        assert!(!flat.contains("x-oxact-locale"), "{flat}");
        assert!(
            !flat.contains("rr_draft"),
            "o token de preview não chega ao JS"
        );
        let trusted = crate::draft::trusted_headers(flat, true, Some("pt"));
        assert!(trusted.ends_with("x-oxact-draft\n1\nx-oxact-locale\npt"));
    }

    #[test]
    fn i18n_leaves_alone_paths_that_an_after_files_or_fallback_rewrite_serves() {
        // `/ajuda` não tem rota, mas uma rewrite afterFiles o leva a `/sobre`
        // (fora de [lang]): o i18n não pode mandar para `/<locale>/ajuda`.
        let m = manifest(json!({ "routes": [
            { "segments": [{ "type": "static", "value": "sobre" }], "kind": "page" },
            { "segments": [{ "type": "dynamic", "name": "lang" }, { "type": "static", "value": "saudacao" }], "kind": "page" }
        ] }));
        let config = AppConfig::from_json(
            &json!({
                "i18n": { "locales": ["pt-BR", "en"], "defaultLocale": "pt-BR", "prefixDefault": true },
                "rewrites": {
                    "afterFiles": [{ "source": "/ajuda", "destination": "/sobre" }],
                    "fallback": [{ "source": "/legado/:path*", "destination": "/sobre" }]
                }
            })
            .to_string(),
        )
        .unwrap();
        let headers = HeaderMap::new();
        let localized =
            |path: &str| m.localized_with_rewrites(&config, "lang", path, None, &headers);
        assert!(!localized("/ajuda"), "rewrite afterFiles");
        assert!(!localized("/legado/x"), "rewrite fallback");
        assert!(localized("/saudacao"), "página de [lang]");
        assert!(
            localized("/nada"),
            "sem rota e sem rewrite: o 404 sai no locale"
        );
        assert!(!localized("/sobre"), "página fora de [lang]");
        let i18n = config.i18n.as_ref().unwrap();
        let decide = |path: &str| i18n.decide(path, None, &headers, |p| localized(p)).0;
        assert!(matches!(decide("/ajuda"), crate::i18n::Outcome::Pass));
        assert!(
            matches!(decide("/saudacao"), crate::i18n::Outcome::Redirect(ref to) if to == "/pt-BR/saudacao")
        );
    }

    #[test]
    fn localized_routes_and_the_proxy_without_the_locale() {
        let m = manifest(json!({ "routes": [
            { "segments": [{ "type": "static", "value": "api" }, { "type": "static", "value": "eco" }], "kind": "route" },
            { "segments": [{ "type": "dynamic", "name": "lang" }, { "type": "static", "value": "admin" }], "kind": "page" },
            // Na ordem do plugin: a estática antes da dinâmica.
            { "segments": [{ "type": "static", "value": "sobre" }], "kind": "page" },
            { "segments": [{ "type": "dynamic", "name": "lang" }], "kind": "page" }
        ] }));
        assert!(m.localized("/admin", "lang"), "casa [lang]");
        assert!(
            m.localized("/nao/existe/mesmo", "lang"),
            "sem rota: o 404 sai no locale"
        );
        assert!(!m.localized("/api/eco", "lang"));
        assert!(!m.localized("/sobre", "lang"), "página fora de [lang]");
        let config = AppConfig::from_json(
            &json!({ "i18n": { "locales": ["pt", "en"], "defaultLocale": "pt" } }).to_string(),
        )
        .unwrap();
        let matchers = RouteManifest::from_value(
            json!({ "routes": [], "proxy": { "matcher": ["/admin/:path*"] } }),
        )
        .unwrap()
        .proxy
        .unwrap();
        let headers = HeaderMap::new();
        for path in ["/admin", "/pt/admin", "/en/admin/x"] {
            assert!(
                proxy_applies(&matchers, &config, path, None, &headers),
                "{path}"
            );
        }
        for path in ["/pt", "/xx/admin", "/pt/sobre"] {
            assert!(
                !proxy_applies(&matchers, &config, path, None, &headers),
                "{path}"
            );
        }
    }

    #[test]
    fn policies_with_redirect() {
        let policies: Vec<RoutePolicy> = serde_json::from_value(json!([
            { "type": "authenticated", "redirect": "/entrar" },
            { "type": "roles", "roles": ["admin"] }
        ]))
        .unwrap();
        let (denied, redirect) = check_policies(&policies, None).unwrap_err();
        assert_eq!(
            (denied, redirect.as_deref()),
            (Denied::Unauthenticated, Some("/entrar"))
        );
        let session = Session {
            user: "ana".into(),
            data: serde_json::Map::new(),
            expires_at: i64::MAX,
            ..Default::default()
        };
        let (denied, redirect) = check_policies(&policies, Some(&session)).unwrap_err();
        assert_eq!((denied, redirect), (Denied::Forbidden, None));
    }

    #[test]
    fn proxy_matchers_and_local_paths() {
        let m = manifest(
            json!({ "routes": [], "proxy": { "matcher": ["/painel/:path*", { "source": "/api/(.*)", "has": [{ "type": "header", "key": "x-a" }] }] } }),
        );
        let matchers = m.proxy.as_ref().unwrap();
        let headers = HeaderMap::new();
        let view = |path| RequestView {
            path,
            query: None,
            headers: &headers,
        };
        assert!(matchers[0].matches(&view("/painel")).is_some());
        assert!(matchers[0].matches(&view("/painel/a/b")).is_some());
        assert!(
            matchers[1].matches(&view("/api/x")).is_none(),
            "falta o header"
        );
        let mut host = HeaderMap::new();
        host.insert(header::HOST, "app.com".parse().unwrap());
        assert_eq!(local_path("/a?b=1", &host).as_deref(), Some("/a?b=1"));
        assert_eq!(
            local_path("https://app.com/x", &host).as_deref(),
            Some("/x")
        );
        assert_eq!(local_path("https://evil.com/x", &host), None);
        assert_eq!(local_path("//evil.com/x", &host), None);
    }

    #[test]
    fn proxy_cannot_swap_the_session_cookie() {
        let mut original = HeaderMap::new();
        original.insert(
            header::COOKIE,
            "a=1; rr_session=verdadeiro".parse().unwrap(),
        );
        let merged = merge_request_headers(
            &original,
            &[
                ("cookie".into(), "rr_session=forjado; b=2".into()),
                ("x-a".into(), "1".into()),
            ],
        );
        assert_eq!(
            merged.get(header::COOKIE).unwrap(),
            "b=2; rr_session=verdadeiro"
        );
        assert_eq!(merged.get("x-a").unwrap(), "1");
        let merged = merge_request_headers(
            &HeaderMap::new(),
            &[("cookie".into(), "rr_session=forjado".into())],
        );
        assert!(merged.get(header::COOKIE).is_none());
    }

    #[test]
    fn what_gets_compressed() {
        for yes in [
            "application/json",
            "text/plain; charset=utf-8",
            "application/ld+json",
            "application/xml",
            "text/javascript",
        ] {
            assert!(compressible(yes), "{yes}");
        }
        for no in [
            "text/event-stream",
            "text/event-stream; charset=utf-8",
            "image/png",
            "application/octet-stream",
            "",
        ] {
            assert!(!compressible(no), "{no}");
        }
    }

    #[tokio::test]
    async fn body_over_the_limit_is_drained_and_refused() {
        let small = read_body(Body::from(vec![b'a'; 10]), 10).await;
        assert_eq!(small.as_deref(), Some(&[b'a'; 10][..]));
        assert!(read_body(Body::from(vec![b'a'; 11]), 10).await.is_none());
        let chunks = futures::stream::iter(
            (0..4).map(|_| Ok::<_, std::io::Error>(Bytes::from(vec![0u8; 1000]))),
        );
        assert!(read_body(Body::from_stream(chunks), 2500).await.is_none());
    }

    #[test]
    fn decodes_like_decode_uri_component() {
        assert_eq!(percent_decode("a%20b").as_deref(), Some("a b"));
        assert_eq!(percent_decode("%C3%A7").as_deref(), Some("ç"));
        assert_eq!(percent_decode("%FF"), None);
        assert_eq!(percent_decode("%2"), None);
    }
}
