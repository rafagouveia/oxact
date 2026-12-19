//! Cache compartilhado por todos os isolates (e pelo servidor HTTP): dados de
//! `cache.set()` e HTML de páginas ISR. Invalidação por tag e por caminho.
//!
//! A memória (moka) é sempre a camada da frente (L1). Com um
//! [`CacheStore`](crate::store::CacheStore) (Redis ou disco), ela vira um
//! cache de dois níveis:
//! - escrita: L1 na hora; o L2 recebe a cópia por uma fila única, em ordem,
//!   sem o isolate esperar;
//! - leitura síncrona (`cache.get`): só o L1;
//! - leitura assíncrona (`cache.wrap`, ISR): L1 e, se faltar, o L2, que
//!   repõe o L1;
//! - invalidação (`revalidateTag`/`revalidatePath`, `delete`, `set` de uma
//!   chave que já existia): local na hora, no L2 em seguida e nas outras
//!   réplicas por pub/sub (consistência eventual, ver `docs/guia/cache-distribuido.md`).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use bytes::Bytes;
use moka::Expiry;
use tokio::sync::{broadcast, mpsc};

use crate::store::{CacheStore, Message, PageMeta, Record, RecordKind, Route, now_ms};

/// Página guardada pelo ISR.
#[derive(Debug)]
pub struct CachedPage {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Bytes,
    /// Variantes comprimidas, calculadas uma vez ao guardar.
    pub brotli: Option<Bytes>,
    pub gzip: Option<Bytes>,
    /// ETag forte do corpo sem compressão (as variantes ganham sufixo).
    pub etag: String,
    pub created: Instant,
    /// Depois disso a página fica "velha": é servida e regenerada.
    pub revalidate: Duration,
    /// Parâmetros de query da chave (`cache.query` da rota). Vão junto para
    /// o L2: outra réplica, ou o próximo boot, reconhece a rota.
    pub query: Vec<String>,
}

impl CachedPage {
    pub fn is_fresh(&self) -> bool {
        self.created.elapsed() < self.revalidate
    }
}

/// Velha ainda serve (stale-while-revalidate) por até 10× o prazo.
fn stale_window(revalidate: Duration) -> Duration {
    revalidate.saturating_mul(10).max(Duration::from_secs(60))
}

#[derive(Debug, Clone)]
enum Value {
    Data { json: Arc<str>, ttl: Duration },
    Page(Arc<CachedPage>),
}

impl Value {
    fn weight(&self) -> u32 {
        let bytes = match self {
            Value::Data { json, .. } => json.len(),
            Value::Page(page) => {
                page.body.len()
                    + page.brotli.as_ref().map_or(0, Bytes::len)
                    + page.gzip.as_ref().map_or(0, Bytes::len)
                    + 256
            }
        };
        u32::try_from(bytes).unwrap_or(u32::MAX)
    }
}

struct PerEntryTtl;

impl Expiry<String, Value> for PerEntryTtl {
    fn expire_after_create(&self, _key: &String, value: &Value, _now: Instant) -> Option<Duration> {
        Some(match value {
            Value::Data { ttl, .. } => *ttl,
            // Uma página que veio do L2 já tem idade.
            Value::Page(page) => {
                stale_window(page.revalidate).saturating_sub(page.created.elapsed())
            }
        })
    }
}

type TagIndex = Arc<Mutex<HashMap<String, HashSet<String>>>>;

/// Prefixo das chaves dos fragmentos `<Cached>` (`data:` + `rr:fragment:`).
const FRAGMENT_PREFIX: &str = "data:rr:fragment:";

/// Escritas esperando o L2. Cheia, as novas são descartadas (com aviso).
const WRITE_QUEUE: usize = 16 * 1024;

/// O que vai para o L2, em ordem.
enum Write {
    Set {
        key: String,
        record: Bytes,
        ttl: Duration,
        tags: Vec<String>,
    },
    Delete(Vec<String>),
    Invalidate(Vec<String>),
    Route(Route),
    /// Avisa quando tudo antes dele já foi gravado.
    Flush(tokio::sync::oneshot::Sender<()>),
}

/// O L2 e o que o liga às outras réplicas.
struct Tier {
    store: Arc<dyn CacheStore>,
    writes: mpsc::Sender<Write>,
    io: tokio::runtime::Handle,
    /// Identifica esta réplica nas mensagens de pub/sub.
    origin: String,
    /// Identifica o build do app. Páginas ISR e fragmentos `<Cached>` de
    /// outro build (um deploy anterior, ou réplicas com versões diferentes
    /// durante um deploy gradual) apontam para JS e CSS que não existem
    /// mais: no L2, valem só para o mesmo build.
    build: String,
    routes: broadcast::Sender<Route>,
    /// Rotas com ISR que o L2 já conhecia no boot.
    boot_routes: Mutex<Vec<Route>>,
    /// Até quando (ms desde 1970) pular as leituras: o store falhou há pouco
    /// e cada falta no L1 não pode esperar o timeout de novo.
    skip_reads_until: AtomicU64,
}

pub struct Cache {
    entries: moka::sync::Cache<String, Value>,
    tags: TagIndex,
    tier: Option<Tier>,
}

impl std::fmt::Debug for Cache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cache")
            .field("entries", &self.entries.entry_count())
            .field("store", &self.tier.as_ref().map(|t| t.store.name()))
            .finish()
    }
}

/// Chave do HTML de uma URL. O servidor passa a URL canônica: o caminho e só
/// os parâmetros de query que a rota declarou em `cache.query` (os outros não
/// criam entradas novas, ver `crates/server/src/isr.rs`).
pub fn page_key(url: &str) -> String {
    format!("page:{url}")
}

fn data_key(key: &str) -> String {
    format!("data:{key}")
}

/// Prefixo das entradas de Flight no ISR (modo RSC): `/_oxact/rsc/x` é o
/// Flight de `/x` (o mesmo de `FLIGHT_PREFIX` em `crates/server`).
const FLIGHT_PREFIX: &str = "/_oxact/rsc";

/// A tag de caminho de uma URL. A entrada de Flight leva a mesma tag do
/// HTML da página: `revalidatePath("/x")` derruba as duas.
fn path_tag(url: &str) -> String {
    let path = url.split('?').next().unwrap_or(url);
    let path = match path.strip_prefix(FLIGHT_PREFIX) {
        Some("") => "/",
        Some(rest) if rest.starts_with('/') => rest,
        _ => path,
    };
    format!("path:{path}")
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Um aviso a cada 10 s no máximo: um Redis fora do ar não enche o log.
fn warn_store(error: &crate::store::StoreError) {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = now_ms();
    let last = LAST.load(Ordering::Relaxed);
    if now.saturating_sub(last) >= 10_000
        && LAST
            .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
    {
        tracing::warn!(%error, "cache: falha no store (L2); a memória continua servindo");
    }
}

impl Cache {
    /// Só memória. `max_bytes`: limite aproximado.
    pub fn new(max_bytes: u64) -> Self {
        let tags: TagIndex = Arc::default();
        let index = Arc::clone(&tags);
        let entries = moka::sync::Cache::builder()
            .max_capacity(max_bytes)
            .weigher(|_key: &String, value: &Value| value.weight())
            .expire_after(PerEntryTtl)
            .eviction_listener(move |key: Arc<String>, _value, _cause| {
                let mut tags = index.lock().unwrap_or_else(|e| e.into_inner());
                tags.retain(|_, keys| {
                    keys.remove(key.as_str());
                    !keys.is_empty()
                });
            })
            .build();
        Self {
            entries,
            tags,
            tier: None,
        }
    }

    /// Memória na frente de `store`. Chame dentro do runtime de IO (o tokio
    /// principal): a fila de escrita e a assinatura de pub/sub rodam nele. O
    /// que o store devolve em [`CacheStore::warm`] (disco) volta para a memória.
    /// `build` identifica a versão do app (ver `Tier::build`).
    pub async fn tiered(max_bytes: u64, store: Arc<dyn CacheStore>, build: &str) -> Arc<Self> {
        let mut cache = Self::new(max_bytes);
        let (writes, queue) = mpsc::channel(WRITE_QUEUE);
        let boot_routes = match store.routes(build).await {
            Ok(routes) => routes,
            Err(error) => {
                warn_store(&error);
                Vec::new()
            }
        };
        let warm = match store.warm().await {
            Ok(records) => records,
            Err(error) => {
                warn_store(&error);
                Vec::new()
            }
        };
        let subscription = store.subscribe();
        cache.tier = Some(Tier {
            store: Arc::clone(&store),
            writes,
            io: tokio::runtime::Handle::current(),
            origin: oxact_security::nonce(),
            build: build.to_owned(),
            routes: broadcast::channel(1024).0,
            boot_routes: Mutex::new(boot_routes),
            skip_reads_until: AtomicU64::new(0),
        });
        let cache = Arc::new(cache);
        let now = now_ms();
        let mut restored = 0usize;
        let mut stale = Vec::new();
        let mut routes = Vec::new();
        for (key, bytes) in warm {
            let Some(record) = Record::decode(&bytes).filter(|r| !r.expired(now)) else {
                continue;
            };
            if let RecordKind::Page { meta, .. } = &record.kind
                && record.build.as_deref() == Some(build)
            {
                let url = record.key.strip_prefix("page:").unwrap_or(&record.key);
                let path = url.split_once('?').map_or(url, |(p, _)| p);
                routes.push((path.to_owned(), meta.query.clone()));
            }
            if cache.fill(record, now).is_some() {
                restored += 1;
            } else {
                stale.push(key);
            }
        }
        if let Some(tier) = &cache.tier {
            tier.boot_routes
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .extend(routes);
        }
        if !stale.is_empty() {
            // HTML de outro build: sai do disco.
            cache.write(Write::Delete(stale));
        }
        if restored > 0 {
            tracing::info!(
                entradas = restored,
                store = store.name(),
                "cache restaurado"
            );
        }
        tokio::spawn(write_loop(Arc::clone(&cache), queue));
        if let Some(messages) = subscription {
            tokio::spawn(subscribe_loop(Arc::downgrade(&cache), messages));
        }
        cache
    }

    /// Nome do L2 (`redis`, `disk`), se houver.
    pub fn store_name(&self) -> Option<&'static str> {
        self.tier.as_ref().map(|t| t.store.name())
    }

    fn index(&self, key: &str, tags: &[String]) {
        let mut index = self.tags.lock().unwrap_or_else(|e| e.into_inner());
        for tag in tags {
            index.entry(tag.clone()).or_default().insert(key.to_owned());
        }
    }

    fn write(&self, write: Write) {
        if let Some(tier) = &self.tier
            && let Err(mpsc::error::TrySendError::Full(_)) = tier.writes.try_send(write)
        {
            // O store não dá conta (ex.: Redis fora do ar): a memória segue
            // certa; o L2 perde esta escrita e se acerta pelo TTL.
            warn_store(&crate::store::StoreError::new(
                "fila de escrita cheia; escrita descartada",
            ));
        }
    }

    /// Entradas e bytes (estimados) no cache, para diagnóstico (MCP do dev).
    pub fn stats(&self) -> (u64, u64) {
        self.entries.run_pending_tasks();
        (self.entries.entry_count(), self.entries.weighted_size())
    }

    pub fn get_data(&self, key: &str) -> Option<Arc<str>> {
        match self.entries.get(&data_key(key))? {
            Value::Data { json, .. } => Some(json),
            Value::Page(_) => None,
        }
    }

    pub fn set_data(&self, key: &str, json: &str, ttl: Duration, tags: &[String]) {
        let key = data_key(key);
        self.index(&key, tags);
        let json: Arc<str> = json.into();
        if self.tier.is_some() {
            let record = Record {
                key: key.clone(),
                tags: tags.to_vec(),
                expires_ms: now_ms().saturating_add(millis(ttl)),
                build: self.build_of(&key),
                kind: RecordKind::Data(Bytes::copy_from_slice(json.as_bytes())),
            };
            self.write(Write::Set {
                key: key.clone(),
                record: record.encode(),
                ttl,
                tags: tags.to_vec(),
            });
        }
        self.entries.insert(key, Value::Data { json, ttl });
    }

    pub fn delete_data(&self, key: &str) {
        let key = data_key(key);
        self.entries.invalidate(&key);
        self.write(Write::Delete(vec![key]));
    }

    pub fn get_page(&self, url: &str) -> Option<Arc<CachedPage>> {
        match self.entries.get(&page_key(url))? {
            Value::Page(page) => Some(page),
            Value::Data { .. } => None,
        }
    }

    pub fn set_page(&self, url: &str, page: CachedPage, tags: &[String]) {
        let key = page_key(url);
        let mut all = tags.to_vec();
        all.push(path_tag(url));
        self.index(&key, &all);
        if self.tier.is_some() {
            let age = page.created.elapsed();
            let created_ms = now_ms().saturating_sub(millis(age));
            let window = stale_window(page.revalidate);
            let record = Record {
                key: key.clone(),
                tags: all.clone(),
                expires_ms: created_ms.saturating_add(millis(window)),
                build: self.build_of(&key),
                kind: RecordKind::Page {
                    meta: PageMeta {
                        status: page.status,
                        headers: page.headers.clone(),
                        etag: page.etag.clone(),
                        created_ms,
                        revalidate_ms: millis(page.revalidate),
                        query: page.query.clone(),
                        body: page.body.len(),
                        brotli: None,
                        gzip: None,
                    },
                    body: page.body.clone(),
                    brotli: page.brotli.clone(),
                    gzip: page.gzip.clone(),
                },
            };
            self.write(Write::Set {
                key: key.clone(),
                record: record.encode(),
                ttl: window.saturating_sub(age),
                tags: all,
            });
        }
        self.entries.insert(key, Value::Page(Arc::new(page)));
    }

    /// Uma página pronta só nesta memória (SSG no boot): não vai ao L2 nem
    /// às outras réplicas, que podem ter uma versão mais nova.
    pub fn seed_page(&self, url: &str, page: CachedPage, tags: &[String]) {
        let key = page_key(url);
        let mut all = tags.to_vec();
        all.push(path_tag(url));
        self.index(&key, &all);
        self.entries.insert(key, Value::Page(Arc::new(page)));
    }

    /// O build que acompanha a chave no L2: páginas e fragmentos `<Cached>`
    /// (HTML com os assets do build); dados de `cache.set` valem entre builds.
    fn build_of(&self, key: &str) -> Option<String> {
        let tier = self.tier.as_ref()?;
        (key.starts_with("page:") || key.starts_with(FRAGMENT_PREFIX)).then(|| tier.build.clone())
    }

    /// Invalida tudo que tem alguma das tags e as páginas dos caminhos, aqui,
    /// no L2 e nas outras réplicas.
    pub fn revalidate(&self, tags: &[String], paths: &[String]) {
        let all: Vec<String> = tags
            .iter()
            .cloned()
            .chain(paths.iter().map(|p| path_tag(p)))
            .collect();
        self.revalidate_local(&all);
        if !all.is_empty() {
            self.write(Write::Invalidate(all));
        }
    }

    /// `tags` já com as de caminho (`path:/x`).
    fn revalidate_local(&self, tags: &[String]) {
        let keys: Vec<String> = {
            let mut index = self.tags.lock().unwrap_or_else(|e| e.into_inner());
            tags.iter()
                .filter_map(|tag| index.remove(tag))
                .flatten()
                .collect()
        };
        for key in keys {
            self.entries.invalidate(&key);
        }
    }

    /// Repõe o L1 com um registro do L2, sem escrever de volta. `None` se o
    /// registro for HTML de outro build.
    fn fill(&self, record: Record, now: u64) -> Option<Value> {
        let expected = self.build_of(&record.key);
        if expected.is_some() && record.build != expected {
            return None;
        }
        let ttl = record.ttl(now);
        let value = match record.kind {
            RecordKind::Data(json) => Value::Data {
                json: std::str::from_utf8(&json).ok()?.into(),
                ttl,
            },
            RecordKind::Page {
                meta,
                body,
                brotli,
                gzip,
            } => {
                let age = Duration::from_millis(now.saturating_sub(meta.created_ms));
                let (created, revalidate) = match Instant::now().checked_sub(age) {
                    Some(created) => (created, Duration::from_millis(meta.revalidate_ms)),
                    // Mais velha que o relógio monotônico: conta como velha.
                    None => (Instant::now(), Duration::ZERO),
                };
                Value::Page(Arc::new(CachedPage {
                    status: meta.status,
                    headers: meta.headers,
                    body,
                    brotli,
                    gzip,
                    etag: meta.etag,
                    created,
                    revalidate,
                    query: meta.query,
                }))
            }
        };
        self.index(&record.key, &record.tags);
        self.entries.insert(record.key, value.clone());
        Some(value)
    }

    /// Lê do L2 (no runtime de IO) e repõe o L1.
    async fn load(&self, key: String) -> Option<Value> {
        let tier = self.tier.as_ref()?;
        let now = now_ms();
        if tier.skip_reads_until.load(Ordering::Relaxed) > now {
            return None;
        }
        let store = Arc::clone(&tier.store);
        let span = oxact_telemetry::enabled().then(|| {
            tracing::info_span!(
                target: oxact_telemetry::TARGET,
                "cache.load",
                otel.name = "cache.load",
                otel.kind = "client",
                db.system.name = store.name(),
                db.operation.name = "GET",
                oxact.cache.hit = tracing::field::Empty,
            )
        });
        let lookup = {
            let key = key.clone();
            async move { store.get(&key).await }
        };
        let result = match &span {
            Some(span) => {
                tracing::Instrument::instrument(tier.io.spawn(lookup), span.clone()).await
            }
            None => tier.io.spawn(lookup).await,
        };
        let bytes = match result {
            Ok(Ok(bytes)) => bytes?,
            Ok(Err(error)) => {
                tier.skip_reads_until
                    .store(now_ms().saturating_add(2_000), Ordering::Relaxed);
                warn_store(&error);
                return None;
            }
            Err(_) => return None,
        };
        let record = Record::decode(&bytes).filter(|r| r.key == key && !r.expired(now))?;
        if let Some(span) = &span {
            span.record("oxact.cache.hit", true);
        }
        self.fill(record, now)
    }

    /// Como [`Cache::get_data`], consultando o L2 se faltar no L1.
    pub async fn load_data(&self, key: &str) -> Option<Arc<str>> {
        if let Some(json) = self.get_data(key) {
            return Some(json);
        }
        match self.load(data_key(key)).await? {
            Value::Data { json, .. } => Some(json),
            Value::Page(_) => None,
        }
    }

    /// Como [`Cache::get_page`], consultando o L2 se faltar no L1.
    pub async fn load_page(&self, url: &str) -> Option<Arc<CachedPage>> {
        if let Some(page) = self.get_page(url) {
            return Some(page);
        }
        match self.load(page_key(url)).await? {
            Value::Page(page) => Some(page),
            Value::Data { .. } => None,
        }
    }

    /// O L2 e a identidade desta réplica nas mensagens (`Message::origin`):
    /// o que WebSocket, revogação de sessão e cron usam entre réplicas.
    pub fn shared_store(&self) -> Option<(Arc<dyn CacheStore>, String)> {
        self.tier
            .as_ref()
            .map(|tier| (Arc::clone(&tier.store), tier.origin.clone()))
    }

    /// Há um L2 para consultar quando falta no L1?
    pub fn tiered_reads(&self) -> bool {
        self.tier.is_some()
    }

    /// Uma rota passou a usar ISR (o L2 e as outras réplicas ficam sabendo).
    pub fn remember_route(&self, path: &str, query: &[String]) {
        self.write(Write::Route((path.to_owned(), query.to_vec())));
    }

    /// Rotas com ISR que o L2 conhecia no boot (uma vez).
    pub fn take_boot_routes(&self) -> Vec<Route> {
        self.tier.as_ref().map_or_else(Vec::new, |tier| {
            std::mem::take(&mut *tier.boot_routes.lock().unwrap_or_else(|e| e.into_inner()))
        })
    }

    /// Rotas com ISR descobertas por outras réplicas.
    pub fn route_updates(&self) -> Option<broadcast::Receiver<Route>> {
        self.tier.as_ref().map(|tier| tier.routes.subscribe())
    }

    /// Mensagem de outra réplica.
    fn apply(&self, message: Message) {
        let Some(tier) = &self.tier else { return };
        if message.origin == tier.origin {
            return;
        }
        if !message.tags.is_empty() {
            self.revalidate_local(&message.tags);
        }
        for key in &message.keys {
            self.entries.invalidate(key);
        }
        // Rotas de outro build (deploy gradual) podem ter outra lista de query.
        if message.build.as_deref() == Some(tier.build.as_str()) {
            for route in message.routes {
                let _ = tier.routes.send(route);
            }
        }
    }

    /// Espera a fila de escrita esvaziar (testes e encerramento).
    pub async fn flush(&self) {
        let Some(tier) = &self.tier else { return };
        let (done, wait) = tokio::sync::oneshot::channel();
        if tier.writes.send(Write::Flush(done)).await.is_ok() {
            let _ = wait.await;
        }
    }
}

async fn write_loop(cache: Arc<Cache>, mut queue: mpsc::Receiver<Write>) {
    // Só um `Weak` enquanto espera: a fila não segura o cache vivo.
    let weak = Arc::downgrade(&cache);
    drop(cache);
    while let Some(write) = queue.recv().await {
        let Some(cache) = weak.upgrade() else { break };
        let Some(tier) = &cache.tier else { break };
        let store = &tier.store;
        let mut message = Message {
            origin: tier.origin.clone(),
            ..Message::default()
        };
        let result = match write {
            Write::Set {
                key,
                record,
                ttl,
                tags,
            } => {
                let result = store.set(&key, record, ttl, &tags).await;
                message.keys.push(key);
                result
            }
            Write::Delete(keys) => {
                let result = store.delete(&keys).await;
                message.keys = keys;
                result
            }
            Write::Invalidate(tags) => {
                let result = store.invalidate(&tags).await;
                message.tags = tags;
                result
            }
            Write::Flush(done) => {
                let _ = done.send(());
                continue;
            }
            Write::Route(route) => {
                let result = store.remember_route(&tier.build, &route.0, &route.1).await;
                message.routes.push(route);
                message.build = Some(tier.build.clone());
                result
            }
        };
        if let Err(error) = result {
            warn_store(&error);
        }
        // Depois do L2: quem recebe e relê já encontra o valor novo.
        if let Ok(text) = serde_json::to_string(&message)
            && let Err(error) = store.publish(&text).await
        {
            warn_store(&error);
        }
    }
}

async fn subscribe_loop(cache: Weak<Cache>, mut messages: mpsc::Receiver<String>) {
    while let Some(text) = messages.recv().await {
        let Some(cache) = cache.upgrade() else { break };
        match serde_json::from_str::<Message>(&text) {
            Ok(message) => cache.apply(message),
            Err(error) => tracing::debug!(%error, "cache: mensagem de pub/sub inválida"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(revalidate: Duration) -> CachedPage {
        CachedPage {
            status: 200,
            headers: vec![],
            body: Bytes::from_static(b"<html>"),
            brotli: None,
            gzip: None,
            etag: String::new(),
            created: Instant::now(),
            revalidate,
            query: vec![],
        }
    }

    #[test]
    fn data_and_tags() {
        let cache = Cache::new(1 << 20);
        cache.set_data("a", "1", Duration::from_secs(60), &["t".into()]);
        cache.set_data("b", "2", Duration::from_secs(60), &[]);
        assert_eq!(cache.get_data("a").as_deref(), Some("1"));
        cache.revalidate(&["t".into()], &[]);
        assert_eq!(cache.get_data("a"), None);
        assert_eq!(cache.get_data("b").as_deref(), Some("2"));
        cache.delete_data("b");
        assert_eq!(cache.get_data("b"), None);
    }

    #[test]
    fn pages_by_tag_and_path() {
        let cache = Cache::new(1 << 20);
        cache.set_page(
            "/tarefas?p=1",
            page(Duration::from_secs(60)),
            &["tarefas".into()],
        );
        cache.set_page("/sobre", page(Duration::from_secs(60)), &[]);
        assert!(cache.get_page("/tarefas?p=1").unwrap().is_fresh());
        cache.revalidate(&[], &["/tarefas".into()]);
        assert!(
            cache.get_page("/tarefas?p=1").is_none(),
            "revalidatePath ignora a query"
        );
        assert!(cache.get_page("/sobre").is_some());
        cache.set_page("/tarefas", page(Duration::ZERO), &["tarefas".into()]);
        assert!(
            !cache.get_page("/tarefas").unwrap().is_fresh(),
            "velha, mas ainda servível"
        );
        cache.revalidate(&["tarefas".into()], &[]);
        assert!(cache.get_page("/tarefas").is_none());
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("oxact-cache-{name}-{}", std::process::id()))
    }

    /// Disco como L2: dados e páginas ISR voltam depois de um "restart", com
    /// a idade e as tags preservadas.
    #[tokio::test]
    async fn disk_tier_survives_restart() {
        let dir = temp_dir("restart");
        let store = Arc::new(crate::store::disk::DiskStore::open(&dir, 1 << 20).unwrap());
        let cache = Cache::tiered(1 << 20, store, "b1").await;
        cache.set_data("a", "{\"v\":1}", Duration::from_secs(60), &["t".into()]);
        let mut fresh = page(Duration::from_secs(60));
        fresh.brotli = Some(Bytes::from_static(b"br"));
        fresh.query = vec!["p".into()];
        cache.set_page("/blog?p=2", fresh, &["blog".into()]);
        cache.set_page("/velha", page(Duration::ZERO), &[]);
        cache.set_data("b", "2", Duration::from_secs(60), &["t2".into()]);
        cache.revalidate(&["t2".into()], &[]);
        cache.flush().await;
        drop(cache);

        let store = Arc::new(crate::store::disk::DiskStore::open(&dir, 1 << 20).unwrap());
        let cache = Cache::tiered(1 << 20, store, "b1").await;
        assert_eq!(cache.get_data("a").as_deref(), Some("{\"v\":1}"));
        assert_eq!(cache.get_data("b"), None, "a tag invalidada não volta");
        let blog = cache.get_page("/blog?p=2").unwrap();
        assert!(blog.is_fresh());
        assert_eq!(blog.brotli.as_deref(), Some(&b"br"[..]));
        assert!(!cache.get_page("/velha").unwrap().is_fresh());
        let mut routes = cache.take_boot_routes();
        routes.sort();
        assert_eq!(
            routes,
            [
                ("/blog".to_owned(), vec!["p".to_owned()]),
                ("/velha".to_owned(), vec![])
            ]
        );
        // A tag continua valendo depois do restart.
        cache.revalidate(&["blog".into()], &[]);
        cache.flush().await;
        assert!(cache.get_page("/blog?p=2").is_none());
        assert!(cache.load_page("/blog?p=2").await.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// HTML de outro build (deploy novo) não volta do disco: os assets dele
    /// já não existem. Dados de `cache.set` voltam. O SSG não escreve no L2.
    #[tokio::test]
    async fn pages_of_another_build_are_dropped() {
        let dir = temp_dir("build");
        let open = || Arc::new(crate::store::disk::DiskStore::open(&dir, 1 << 20).unwrap());
        let cache = Cache::tiered(1 << 20, open(), "v1").await;
        cache.set_page("/a", page(Duration::from_secs(60)), &[]);
        cache.set_data("rr:fragment:x", "\"<p>\"", Duration::from_secs(60), &[]);
        cache.set_data("dado", "1", Duration::from_secs(60), &[]);
        cache.seed_page("/ssg", page(Duration::from_secs(60)), &[]);
        cache.flush().await;
        drop(cache);

        let same = Cache::tiered(1 << 20, open(), "v1").await;
        assert!(same.get_page("/a").is_some());
        assert!(same.get_page("/ssg").is_none(), "o SSG fica só na memória");
        drop(same);

        let next = Cache::tiered(1 << 20, open(), "v2").await;
        assert!(next.get_page("/a").is_none(), "página do build anterior");
        assert!(
            next.get_data("rr:fragment:x").is_none(),
            "fragmento do build anterior"
        );
        assert_eq!(next.get_data("dado").as_deref(), Some("1"));
        assert!(next.take_boot_routes().is_empty());
        next.flush().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Modo RSC: o HTML e o Flight da mesma URL são duas entradas (a chave é
    /// a URL mais o tipo) com as mesmas tags; as duas vão ao disco com o
    /// build, voltam no boot e caem juntas no `revalidatePath`.
    #[tokio::test]
    async fn html_and_flight_variants_share_tags_and_build() {
        let dir = temp_dir("flight");
        let open = || Arc::new(crate::store::disk::DiskStore::open(&dir, 1 << 20).unwrap());
        let cache = Cache::tiered(1 << 20, open(), "v1").await;
        cache.set_page("/blog?p=1", page(Duration::from_secs(60)), &["blog".into()]);
        cache.set_page(
            "/_oxact/rsc/blog?p=1",
            page(Duration::from_secs(60)),
            &["blog".into()],
        );
        cache.set_page("/", page(Duration::from_secs(60)), &[]);
        cache.set_page("/_oxact/rsc", page(Duration::from_secs(60)), &[]);
        cache.flush().await;
        drop(cache);

        let cache = Cache::tiered(1 << 20, open(), "v1").await;
        assert!(cache.get_page("/blog?p=1").is_some());
        assert!(cache.get_page("/_oxact/rsc/blog?p=1").is_some());
        let mut routes: Vec<String> = cache
            .take_boot_routes()
            .into_iter()
            .map(|(p, _)| p)
            .collect();
        routes.sort();
        assert_eq!(routes, ["/", "/_oxact/rsc", "/_oxact/rsc/blog", "/blog"]);
        cache.revalidate(&[], &["/blog".into(), "/".into()]);
        assert!(
            cache.get_page("/_oxact/rsc/blog?p=1").is_none(),
            "o Flight cai junto"
        );
        assert!(cache.get_page("/_oxact/rsc").is_none());
        cache.flush().await;
        drop(cache);

        let cache = Cache::tiered(1 << 20, open(), "v1").await;
        assert!(cache.get_page("/blog?p=1").is_none());
        assert!(cache.get_page("/_oxact/rsc/blog?p=1").is_none());
        drop(cache);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
