//! Pré-aquecimento guiado pelo tráfego (Fase 15): a nossa versão do TPR do
//! Vinext, sem CDN nem analytics de fornecedor.
//!
//! - O binário conta os hits das URLs cacheáveis (ISR, SSG ou PPR), com
//!   memória limitada: um mapa de no máximo `capacity` contadores; cheio, os
//!   contadores caem pela metade e os que zeram saem (as URLs frias somem,
//!   as quentes ficam). Só entram requisições sem sessão, e só a URL canônica
//!   (a query fora da lista `cache.query` da rota já foi descartada).
//! - A cada `interval`, grava as top N em `<dir>/warm.json` (escrita atômica).
//! - No boot, antes de ouvir a porta, renderiza essas URLs (como uma
//!   requisição anônima, pelo mesmo caminho de uma requisição de verdade) até
//!   o `budget`: o ISR e os shells do PPR já começam quentes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::{HeaderMap, Request};
use futures::StreamExt;
use serde::{Deserialize, Serialize};

use crate::App;

/// URLs maiores que isso não são contadas.
const MAX_URL: usize = 512;
/// Teto do aquecimento durante um handoff (a antiga espera 30 s).
const HANDOFF_BUDGET: Duration = Duration::from_secs(20);
/// Header interno das requisições do aquecimento (não contam como tráfego).
pub(crate) const WARM_HEADER: &str = "x-oxact-warm";

/// `server.warm` do `oxact.config.ts`.
#[derive(Debug, Clone)]
pub struct WarmOptions {
    /// Onde fica o `warm.json`.
    pub dir: PathBuf,
    /// Quantas URLs gravar e aquecer.
    pub top: usize,
    /// Intervalo entre gravações.
    pub interval: Duration,
    /// Teto do aquecimento no boot; zero aquece em segundo plano, sem esperar.
    pub budget: Duration,
    /// Contar o tráfego e gravar o arquivo (desligado, só aquece).
    pub record: bool,
}

impl Default for WarmOptions {
    fn default() -> Self {
        Self {
            dir: PathBuf::from(".oxact"),
            top: 100,
            interval: Duration::from_secs(60),
            budget: Duration::from_secs(10),
            record: true,
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawWarm {
    dir: Option<String>,
    top: Option<usize>,
    interval: Option<f64>,
    budget_ms: Option<u64>,
    record: Option<bool>,
}

impl WarmOptions {
    /// `server.warm`: `true`, `false` ou `{ dir, top, interval, budgetMs, record }`.
    /// `OXACT_WARM_DIR` troca o diretório (e liga o recurso);
    /// `OXACT_WARM_TOP`, a quantidade de URLs.
    pub fn from_config(value: Option<&serde_json::Value>) -> anyhow::Result<Option<Self>> {
        let env_dir = std::env::var_os("OXACT_WARM_DIR").filter(|d| !d.is_empty());
        let raw = match value {
            None | Some(serde_json::Value::Null) | Some(serde_json::Value::Bool(false))
                if env_dir.is_none() =>
            {
                return Ok(None);
            }
            None | Some(serde_json::Value::Null) | Some(serde_json::Value::Bool(_)) => {
                RawWarm::default()
            }
            Some(value) => serde_json::from_value::<RawWarm>(value.clone())
                .map_err(|e| anyhow::anyhow!("server.warm: {e}"))?,
        };
        let mut options = Self::default();
        if let Some(dir) = raw.dir {
            options.dir = dir.into();
        }
        if let Some(dir) = env_dir {
            options.dir = dir.into();
        }
        if let Some(top) = raw.top {
            options.top = top.clamp(1, 10_000);
        }
        if let Some(interval) = raw.interval {
            if !(1.0..=86_400.0).contains(&interval) {
                anyhow::bail!("server.warm.interval: entre 1 e 86400 segundos");
            }
            options.interval = Duration::from_secs_f64(interval);
        }
        if let Some(budget) = raw.budget_ms {
            options.budget = Duration::from_millis(budget.min(600_000));
        }
        if let Some(record) = raw.record {
            options.record = record;
        }
        if let Some(top) = std::env::var("OXACT_WARM_TOP")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
        {
            options.top = top.clamp(1, 10_000);
        }
        Ok(Some(options))
    }

    fn file(&self) -> PathBuf {
        self.dir.join("warm.json")
    }
}

/// Contadores com memória limitada (ver o topo do módulo).
#[derive(Debug)]
struct Counter {
    counts: HashMap<String, u64>,
    capacity: usize,
}

impl Counter {
    fn new(capacity: usize) -> Self {
        Self {
            counts: HashMap::with_capacity(capacity.min(4096)),
            capacity,
        }
    }

    fn hit(&mut self, url: &str, by: u64) {
        if let Some(count) = self.counts.get_mut(url) {
            *count = count.saturating_add(by);
            return;
        }
        if self.counts.len() >= self.capacity {
            self.decay();
        }
        self.counts.insert(url.to_owned(), by);
    }

    /// Cheio: tudo cai pela metade e o que zera sai. Se ainda sobrar demais
    /// (todas quentes), sai o quarto menos acessado.
    fn decay(&mut self) {
        self.counts.retain(|_, count| {
            *count /= 2;
            *count > 0
        });
        let limit = self.capacity * 3 / 4;
        if self.counts.len() > limit {
            let mut values: Vec<u64> = self.counts.values().copied().collect();
            let cut = self.counts.len() - limit;
            let (_, threshold, _) = values.select_nth_unstable(cut);
            let threshold = *threshold;
            let mut removed = 0;
            self.counts.retain(|_, count| {
                if *count < threshold || (*count == threshold && removed < cut) {
                    removed += 1;
                    false
                } else {
                    true
                }
            });
        }
    }

    fn top(&self, n: usize) -> Vec<WarmUrl> {
        let mut list: Vec<WarmUrl> = self
            .counts
            .iter()
            .map(|(url, hits)| WarmUrl {
                url: url.clone(),
                hits: *hits,
            })
            .collect();
        list.sort_by(|a, b| b.hits.cmp(&a.hits).then_with(|| a.url.cmp(&b.url)));
        list.truncate(n);
        list
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WarmUrl {
    pub url: String,
    pub hits: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WarmFile {
    pub version: u32,
    /// Segundos Unix da gravação.
    pub updated: u64,
    pub urls: Vec<WarmUrl>,
}

pub(crate) struct Warm {
    options: WarmOptions,
    counter: Mutex<Counter>,
}

/// Só caminhos do app (sem `//`, sem as rotas internas, sem fragmentos).
fn acceptable(url: &str) -> bool {
    url.len() <= MAX_URL
        && url.starts_with('/')
        && !url.starts_with("//")
        && !url.starts_with("/_oxact/")
        && !url.contains('#')
        && url.bytes().all(|b| b.is_ascii_graphic())
}

impl Warm {
    pub(crate) fn new(options: WarmOptions) -> Self {
        let capacity = (options.top * 8).max(256);
        Self {
            options,
            counter: Mutex::new(Counter::new(capacity)),
        }
    }

    /// Uma resposta cacheável servida para `url` (canônica) sem sessão.
    pub(crate) fn record(&self, url: &str, request: &HeaderMap) {
        if !self.options.record || request.contains_key(WARM_HEADER) || !acceptable(url) {
            return;
        }
        self.counter
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .hit(url, 1);
    }

    /// As URLs mais acessadas agora (para o handoff).
    pub(crate) fn hot(&self) -> Vec<WarmUrl> {
        self.snapshot().urls
    }

    fn snapshot(&self) -> WarmFile {
        let urls = self
            .counter
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .top(self.options.top);
        let updated = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        WarmFile {
            version: 1,
            updated,
            urls,
        }
    }

    /// Grava as top N (arquivo temporário + rename: nunca um JSON pela metade).
    pub(crate) fn save(&self) -> std::io::Result<()> {
        if !self.options.record {
            return Ok(());
        }
        let file = self.snapshot();
        write_file(&self.options.file(), &file)
    }
}

pub(crate) fn write_file(path: &Path, file: &WarmFile) -> std::io::Result<()> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let json = serde_json::to_vec_pretty(file).map_err(std::io::Error::other)?;
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)
}

/// Lê um `warm.json` (ausente: lista vazia).
pub fn read_file(path: &Path) -> anyhow::Result<Vec<WarmUrl>> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(anyhow::anyhow!("{}: {error}", path.display())),
    };
    let file: WarmFile = serde_json::from_str(&text)
        .map_err(|e| anyhow::anyhow!("{}: JSON inválido: {e}", path.display()))?;
    if file.version != 1 {
        anyhow::bail!("{}: versão {} desconhecida", path.display(), file.version);
    }
    Ok(file
        .urls
        .into_iter()
        .filter(|entry| acceptable(&entry.url))
        .collect())
}

/// Resultado do aquecimento, para o log (e para o benchmark).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WarmReport {
    pub warmed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub ms: u64,
}

/// Aquece o cache com as URLs do arquivo e começa a contagem. Com `budget`
/// maior que zero, espera o aquecimento (até o teto) antes de devolver.
/// `inherited`: a lista que a instância anterior passou no handoff (mais nova
/// que o arquivo); sem ela, o `warm.json`.
pub(crate) async fn start(app: &Arc<App>, inherited: Option<Vec<WarmUrl>>) -> Option<WarmReport> {
    let warm = app.warm.as_ref()?;
    let options = warm.options.clone();
    let handoff = inherited.is_some();
    let urls = match inherited.filter(|urls| !urls.is_empty()) {
        Some(urls) => urls.into_iter().filter(|u| acceptable(&u.url)).collect(),
        None => match read_file(&options.file()) {
            Ok(urls) => urls,
            Err(error) => {
                tracing::warn!(%error, "warm.json ignorado");
                Vec::new()
            }
        },
    };
    // O histórico continua: os contadores começam com metade do que havia.
    {
        let mut counter = warm.counter.lock().unwrap_or_else(|e| e.into_inner());
        for entry in &urls {
            counter.hit(&entry.url, (entry.hits / 2).max(1));
        }
    }
    if options.record {
        let app = Arc::clone(app);
        let interval = options.interval;
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let Some(warm) = app.warm.as_ref() else {
                    return;
                };
                if let Err(error) = warm.save() {
                    tracing::warn!(%error, "warm.json não foi gravado");
                }
            }
        });
    }
    let mut list: Vec<String> = urls.into_iter().map(|entry| entry.url).collect();
    list.truncate(options.top);
    if list.is_empty() {
        return None;
    }
    let job = warm_urls(Arc::clone(app), list);
    // No handoff a antiga espera o "pronto" por até 30 s: o teto fica abaixo.
    let budget = if handoff {
        options.budget.min(HANDOFF_BUDGET)
    } else {
        options.budget
    };
    if budget.is_zero() {
        tokio::spawn(job);
        return None;
    }
    let started = Instant::now();
    match tokio::time::timeout(budget, job).await {
        Ok(report) => Some(report),
        Err(_) => {
            tracing::warn!(
                budget_ms = budget.as_millis() as u64,
                "aquecimento passou do teto; o resto fica para o tráfego"
            );
            Some(WarmReport {
                ms: started.elapsed().as_millis() as u64,
                ..WarmReport::default()
            })
        }
    }
}

/// Renderiza cada URL como uma requisição anônima (a borda inteira: regras
/// da config, proxy, policies), algumas de cada vez.
pub(crate) async fn warm_urls(app: Arc<App>, urls: Vec<String>) -> WarmReport {
    let started = Instant::now();
    let parallel = (app.pool.size() * 2).max(2);
    let results: Vec<Outcome> = futures::stream::iter(urls)
        .map(|url| {
            let app = Arc::clone(&app);
            async move { warm_one(&app, &url).await }
        })
        .buffer_unordered(parallel)
        .collect()
        .await;
    let mut report = WarmReport::default();
    for outcome in results {
        match outcome {
            Outcome::Warmed => report.warmed += 1,
            Outcome::Skipped => report.skipped += 1,
            Outcome::Failed => report.failed += 1,
        }
    }
    report.ms = started.elapsed().as_millis() as u64;
    tracing::info!(
        warmed = report.warmed,
        skipped = report.skipped,
        failed = report.failed,
        ms = report.ms,
        "cache aquecido"
    );
    report
}

enum Outcome {
    Warmed,
    Skipped,
    Failed,
}

/// O caminho interno na forma pública. Com i18n, o caminho que o cache vê
/// leva sempre o locale (`/pt/sobre`); o do locale sem prefixo é público sem
/// ele (`/sobre`), e pedir o interno daria um redirect.
fn public_url(app: &App, url: &str) -> String {
    let config = app.edge.current_config();
    let Some(i18n) = config.i18n.as_ref() else {
        return url.to_owned();
    };
    let (path, query) = url
        .split_once('?')
        .map_or((url, None), |(p, q)| (p, Some(q)));
    if i18n.locale_of(path).is_none() {
        return url.to_owned();
    }
    match i18n.decide(path, query, &HeaderMap::new(), |_| true).0 {
        crate::i18n::Outcome::Redirect(location) => location,
        _ => url.to_owned(),
    }
}

async fn warm_one(app: &Arc<App>, url: &str) -> Outcome {
    let Ok(request) = Request::get(public_url(app, url))
        .header(WARM_HEADER, "1")
        .body(Body::empty())
    else {
        return Outcome::Failed;
    };
    let response = crate::serve_page(app, request, None).await;
    let status = response.status();
    let cache = response
        .headers()
        .get("x-oxact-cache")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    // O ISR guarda a página quando o corpo termina.
    let mut body = response.into_body().into_data_stream();
    while let Some(chunk) = body.next().await {
        if chunk.is_err() {
            return Outcome::Failed;
        }
    }
    if !status.is_success() {
        return Outcome::Failed;
    }
    // PPR: o SSR ensinou que a rota tem shell; gera agora, antes do tráfego.
    if let Some(ppr) = app.ppr.as_ref()
        && let Some(key) = ppr.canonical(url)
    {
        return match tokio::time::timeout(crate::ppr::WARM_TIMEOUT, ppr.warm(app, &key)).await {
            Ok(Ok(_)) => Outcome::Warmed,
            Ok(Err(error)) => {
                tracing::warn!(%url, %error, "aquecimento do PPR falhou");
                Outcome::Failed
            }
            Err(_) => Outcome::Failed,
        };
    }
    match cache.as_str() {
        // Já estava no cache (SSG) ou acabou de entrar.
        "HIT" | "STALE" | "MISS" => Outcome::Warmed,
        _ => Outcome::Skipped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counter_keeps_hot_urls_in_bounded_memory() {
        let mut counter = Counter::new(64);
        for round in 0..2000u64 {
            for _ in 0..5 {
                counter.hit("/quente", 1);
            }
            counter.hit("/morna", 1);
            // Uma URL nova por rodada: tráfego de cauda longa.
            counter.hit(&format!("/fria/{round}"), 1);
        }
        assert!(counter.counts.len() <= 64, "memória limitada");
        let top = counter.top(2);
        assert_eq!(top[0].url, "/quente");
        assert_eq!(top[1].url, "/morna");
    }

    #[test]
    fn decay_with_all_hot_drops_a_quarter() {
        let mut counter = Counter::new(8);
        for i in 0..8 {
            counter.hit(&format!("/{i}"), 100 + i as u64);
        }
        counter.hit("/nova", 1);
        assert!(counter.counts.len() <= 7);
        assert!(counter.counts.contains_key("/7"), "a mais quente fica");
    }

    #[test]
    fn only_app_paths() {
        assert!(acceptable("/produtos?page=2"));
        assert!(!acceptable("//evil.com"));
        assert!(!acceptable("/_oxact/data"));
        assert!(!acceptable("https://x"));
        assert!(!acceptable("/a b"));
        assert!(!acceptable(&format!("/{}", "a".repeat(600))));
    }

    #[test]
    fn options_from_config() {
        assert!(WarmOptions::from_config(None).unwrap().is_none());
        let on = WarmOptions::from_config(Some(&serde_json::json!(true)))
            .unwrap()
            .unwrap();
        assert_eq!(on.top, 100);
        let custom = WarmOptions::from_config(Some(&serde_json::json!({
            "dir": "/tmp/x", "top": 5, "interval": 2, "budgetMs": 0, "record": false
        })))
        .unwrap()
        .unwrap();
        assert_eq!(custom.dir, PathBuf::from("/tmp/x"));
        assert_eq!(custom.top, 5);
        assert_eq!(custom.interval, Duration::from_secs(2));
        assert!(custom.budget.is_zero());
        assert!(!custom.record);
        assert!(WarmOptions::from_config(Some(&serde_json::json!({ "tpo": 1 }))).is_err());
    }

    #[test]
    fn file_roundtrip() {
        let dir = std::env::temp_dir().join(format!("rr-warm-{}", std::process::id()));
        let path = dir.join("warm.json");
        let file = WarmFile {
            version: 1,
            updated: 1,
            urls: vec![
                WarmUrl {
                    url: "/a".into(),
                    hits: 3,
                },
                WarmUrl {
                    url: "//fora".into(),
                    hits: 9,
                },
            ],
        };
        write_file(&path, &file).unwrap();
        let urls = read_file(&path).unwrap();
        assert_eq!(
            urls,
            [WarmUrl {
                url: "/a".into(),
                hits: 3
            }]
        );
        assert!(read_file(&dir.join("nada.json")).unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
