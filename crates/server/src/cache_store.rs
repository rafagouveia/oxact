//! Qual cache compartilhado o servidor usa: só memória (padrão), memória na
//! frente do Redis, ou memória na frente do disco. Ver `CacheStore` em
//! `oxact_runtime::store` e `docs/guia/cache-distribuido.md`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, bail};
use oxact_runtime::cache::Cache;

use crate::config::CacheSection;

// As revogações de sessões também vivem no disco. Não abra um diretório
// vazio se a instalação já possui dados do protocolo v1.
fn default_disk_dir(root: &Path) -> std::io::Result<PathBuf> {
    let prior = root.join(format!(".{}/cache", oxact_security::V1_NAMESPACE));
    if prior.try_exists()? {
        Ok(prior)
    } else {
        Ok(root.join(".oxact/cache"))
    }
}

/// 256 MiB de memória (L1), como antes.
pub const DEFAULT_MAX_MEMORY: u64 = 256 * 1024 * 1024;
/// 1 GiB em disco.
pub const DEFAULT_MAX_DISK: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreKind {
    Memory,
    Redis,
    Disk,
}

impl std::str::FromStr for StoreKind {
    type Err = String;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "memory" => Ok(Self::Memory),
            "redis" => Ok(Self::Redis),
            "disk" => Ok(Self::Disk),
            other => Err(format!(
                "cache store inválido: {other} (use memory, redis ou disk)"
            )),
        }
    }
}

/// O que veio de flag ou variável de ambiente (vence a config).
#[derive(Debug, Clone, Default)]
pub struct CacheOptions {
    /// `--cache-store` / `OXACT_CACHE_STORE`.
    pub store: Option<StoreKind>,
    /// `REDIS_URL`.
    pub redis_url: Option<String>,
    /// `--cache-dir` / `OXACT_CACHE_DIR`.
    pub dir: Option<PathBuf>,
    /// `--cache-max-memory` / `OXACT_CACHE_MAX_MEMORY` (bytes).
    pub max_memory: Option<u64>,
}

/// O cache resolvido: flags e ambiente, depois a config, depois o padrão.
/// `REDIS_URL` sozinho já liga o Redis; `--cache-dir` sozinho, o disco.
/// `build` identifica a versão do app: páginas e fragmentos de outro build no
/// L2 são ignorados.
pub(crate) async fn build(
    options: &CacheOptions,
    config: &CacheSection,
    build: &str,
) -> anyhow::Result<Arc<Cache>> {
    let configured = config
        .store
        .as_deref()
        .map(str::parse::<StoreKind>)
        .transpose()
        .map_err(anyhow::Error::msg)
        .context("cache.store")?;
    let kind = options
        .store
        .or(configured)
        .or_else(|| options.redis_url.as_ref().map(|_| StoreKind::Redis))
        .or_else(|| options.dir.as_ref().map(|_| StoreKind::Disk))
        .unwrap_or(StoreKind::Memory);
    let memory = options
        .max_memory
        .or(config.max_memory)
        .unwrap_or(DEFAULT_MAX_MEMORY);
    let cache = match kind {
        StoreKind::Memory => Arc::new(Cache::new(memory)),
        StoreKind::Disk => {
            let dir = match options
                .dir
                .clone()
                .or_else(|| config.disk.as_ref()?.dir.clone().map(PathBuf::from))
            {
                Some(dir) => dir,
                None => default_disk_dir(Path::new(""))?,
            };
            let max = config
                .disk
                .as_ref()
                .and_then(|d| d.max_bytes)
                .unwrap_or(DEFAULT_MAX_DISK);
            let open_dir = dir.clone();
            let store = tokio::task::spawn_blocking(move || {
                oxact_runtime::store::disk::DiskStore::open(open_dir, max)
            })
            .await?
            .map_err(|e| anyhow::anyhow!("cache em disco: {e}"))?;
            tracing::info!(dir = %dir.display(), max_bytes = max, "cache em disco");
            Cache::tiered(memory, Arc::new(store), build).await
        }
        StoreKind::Redis => redis(options, config, memory, build).await?,
    };
    Ok(cache)
}

#[cfg(feature = "redis")]
async fn redis(
    options: &CacheOptions,
    config: &CacheSection,
    memory: u64,
    build: &str,
) -> anyhow::Result<Arc<Cache>> {
    let Some(url) = options
        .redis_url
        .clone()
        .or_else(|| config.redis.as_ref()?.url.clone())
    else {
        bail!("cache no Redis sem URL: defina REDIS_URL ou cache.redis.url");
    };
    let prefix = config.redis.as_ref().and_then(|r| r.prefix.clone());
    oxact_runtime::install_crypto_provider();
    let store = tokio::time::timeout(
        Duration::from_secs(10),
        oxact_runtime::store::redis::RedisStore::connect(&url, prefix.as_deref()),
    )
    .await
    .map_err(|_| anyhow::anyhow!("Redis não respondeu em 10 s"))?
    .map_err(|e| anyhow::anyhow!("{e}"))?;
    tracing::info!("cache compartilhado no Redis");
    Ok(Cache::tiered(memory, Arc::new(store), build).await)
}

#[cfg(not(feature = "redis"))]
async fn redis(_: &CacheOptions, _: &CacheSection, _: u64, _: &str) -> anyhow::Result<Arc<Cache>> {
    let _ = Duration::ZERO;
    bail!("este binário foi compilado sem Redis: use a feature `redis`")
}

/// Liga o ISR às rotas que o L2 já conhecia e às que outras réplicas
/// descobrirem.
pub(crate) fn connect_isr(app: &Arc<crate::App>) {
    let Some(isr) = app.isr.as_ref() else { return };
    let cache = app.pool.cache();
    for (path, query) in cache.take_boot_routes() {
        // Rotas do PPR vêm com o prefixo dele (`ppr::Ppr::learn`).
        if app
            .ppr
            .as_ref()
            .is_some_and(|ppr| ppr.learn_route(&path, &query))
        {
            continue;
        }
        isr.learn(path, query);
    }
    let Some(mut updates) = cache.route_updates() else {
        return;
    };
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        loop {
            match updates.recv().await {
                Ok((path, query)) => {
                    let Some(app) = app.upgrade() else { break };
                    if app
                        .ppr
                        .as_ref()
                        .is_some_and(|ppr| ppr.learn_route(&path, &query))
                    {
                        continue;
                    }
                    if let Some(isr) = app.isr.as_ref() {
                        isr.learn(path, query);
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;

    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use oxact_runtime::{PoolOptions, RenderPool, ServerSource};

    use super::*;
    use crate::options::HttpOptions;

    #[test]
    fn disk_upgrade_reuses_revocations() {
        let root = std::env::temp_dir().join(format!("oxact-upgrade-{}", std::process::id()));
        let old = root.join(format!(".{}/cache", oxact_security::V1_NAMESPACE));
        std::fs::create_dir(&root).unwrap();
        assert_eq!(default_disk_dir(&root).unwrap(), root.join(".oxact/cache"));
        std::fs::create_dir_all(&old).unwrap();
        assert_eq!(default_disk_dir(&root).unwrap(), old);
        std::fs::remove_dir_all(root).unwrap();
    }

    const BUNDLE: &str = r#"
        const host = globalThis.__oxact_host;
        let renders = 0;
        globalThis.__oxact_handler = async (id, input) => {
          host.begin(id);
          renders++;
          const tag = input.url === "/outra" ? "t2" : "t";
          host.head(id, 200, [["x-oxact-cache", "60;" + tag]]);
          await host.chunk(id, "<html>" + input.url + " #" + renders + "</html>");
          host.end(id);
        };
        globalThis.__oxact_invoke_handler = async (id) => {
          host.reply(id, []);
          host.end(id);
        };
    "#;

    /// Um "processo" do servidor com o cache em `dir`.
    async fn server(dir: &std::path::Path) -> (crate::http::Http, Arc<crate::App>) {
        let options = CacheOptions {
            store: Some(StoreKind::Disk),
            dir: Some(dir.to_owned()),
            ..CacheOptions::default()
        };
        server_with(&options, &CacheSection::default()).await
    }

    async fn server_with(
        options: &CacheOptions,
        section: &CacheSection,
    ) -> (crate::http::Http, Arc<crate::App>) {
        let cache = build(options, section, "b1").await.unwrap();
        let pool = RenderPool::start(
            ServerSource::Bundle(BUNDLE.to_owned()),
            PoolOptions {
                workers: 1,
                cache: Some(cache),
                ..PoolOptions::default()
            },
        )
        .unwrap();
        let manifest = crate::actions::load_manifest(&pool).await.unwrap();
        let security = crate::security(crate::SecurityConfig {
            secret: None,
            secure_cookies: true,
            ..crate::SecurityConfig::default()
        })
        .unwrap();
        let (assets, images) = crate::images::production(vec![], &[]);
        let app = crate::prod::app(
            pool,
            vec![],
            oxact_bundle::StaticFiles::new(assets),
            manifest,
            security,
            HttpOptions::default(),
            crate::edge::Edge::default(),
            images,
        )
        .unwrap();
        connect_isr(&app);
        (crate::http::Http::new(Arc::clone(&app)), app)
    }

    async fn get(http: &crate::http::Http, path: &str) -> (String, String, String) {
        let peer: SocketAddr = "127.0.0.1:9".parse().unwrap();
        let request = Request::get(path).body(Body::empty()).unwrap();
        let response = http.respond(request, peer).await.unwrap();
        let header = |name: &str| {
            response
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned()
        };
        let (state, etag) = (header("x-oxact-cache"), header("etag"));
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (state, String::from_utf8(body.to_vec()).unwrap(), etag)
    }

    #[tokio::test]
    async fn store_resolution_flags_then_config_then_env_hints() {
        let none = CacheOptions::default();
        let memory = build(&none, &CacheSection::default(), "b").await.unwrap();
        assert_eq!(memory.store_name(), None, "padrão: só memória");
        let bad = CacheSection {
            store: Some("memcached".into()),
            ..CacheSection::default()
        };
        assert!(build(&none, &bad, "b").await.is_err());
        let redis_without_url = CacheSection {
            store: Some("redis".into()),
            ..CacheSection::default()
        };
        assert!(build(&none, &redis_without_url, "b").await.is_err());
        // A flag vence a config.
        let flag = CacheOptions {
            store: Some(StoreKind::Memory),
            ..CacheOptions::default()
        };
        assert_eq!(
            build(&flag, &redis_without_url, "b")
                .await
                .unwrap()
                .store_name(),
            None
        );
        // Só `--cache-dir`: disco.
        let dir = std::env::temp_dir().join(format!("oxact-resolve-{}", std::process::id()));
        let disk = CacheOptions {
            dir: Some(dir.clone()),
            ..CacheOptions::default()
        };
        assert_eq!(
            build(&disk, &CacheSection::default(), "b")
                .await
                .unwrap()
                .store_name(),
            Some("disk")
        );
        let _ = std::fs::remove_dir_all(dir);
        // A seção da config chega do JSON.
        let config = crate::AppConfig::from_json(
            r#"{"cache":{"store":"disk","maxMemory":1024,"disk":{"dir":"/tmp/x","maxBytes":9}}}"#,
        )
        .unwrap();
        assert_eq!(config.cache.store.as_deref(), Some("disk"));
        assert_eq!(config.cache.max_memory, Some(1024));
        assert_eq!(config.cache.disk.unwrap().max_bytes, Some(9));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn isr_pages_survive_a_restart_with_the_disk_store() {
        let dir = std::env::temp_dir().join(format!("oxact-isr-disk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let (http, app) = server(&dir).await;
        let (state, first, _) = get(&http, "/pagina").await;
        assert_eq!(
            (state.as_str(), first.as_str()),
            ("MISS", "<html>/pagina #1</html>")
        );
        let (state, _, etag) = get(&http, "/pagina").await;
        assert_eq!(state, "HIT");
        assert_eq!(get(&http, "/outra").await.0, "MISS");
        // revalidateTag antes do restart: a página da tag não volta.
        app.pool.cache().revalidate(&["t2".into()], &[]);
        app.pool.cache().flush().await;

        // "Restart": outro pool e outro cache, a mesma pasta. A rota já é
        // conhecida no boot e a página sai do disco, sem renderizar.
        let (http, _app) = server(&dir).await;
        let (state, body, again) = get(&http, "/pagina").await;
        assert_eq!(state, "HIT");
        assert_eq!(body, first, "o mesmo HTML de antes do restart");
        assert_eq!(again, etag);
        let (state, body, _) = get(&http, "/outra").await;
        assert_eq!(
            (state.as_str(), body.as_str()),
            ("MISS", "<html>/outra #1</html>")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Duas réplicas com o mesmo Redis: a página que A renderizou sai do
    /// cache em B (a rota chega por pub/sub), e o `revalidateTag` de B
    /// derruba a cópia de A. Precisa de `OXACT_TEST_REDIS_URL`.
    #[cfg(feature = "redis")]
    #[tokio::test(flavor = "multi_thread")]
    async fn replicas_share_isr_pages_through_redis() {
        let Ok(url) = std::env::var("OXACT_TEST_REDIS_URL") else {
            eprintln!("OXACT_TEST_REDIS_URL ausente: teste do Redis pulado");
            return;
        };
        let options = CacheOptions {
            redis_url: Some(url),
            ..CacheOptions::default()
        };
        let section = CacheSection {
            redis: Some(crate::config::RedisSection {
                url: None,
                prefix: Some(format!("rr-isr-{}", std::process::id())),
            }),
            ..CacheSection::default()
        };
        let (a, app_a) = server_with(&options, &section).await;
        let (b, _app_b) = server_with(&options, &section).await;
        let (state, first, _) = get(&a, "/pagina").await;
        assert_eq!(state, "MISS");
        app_a.pool.cache().flush().await;
        // B aprende a rota pelo pub/sub e acha a página no Redis.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let (state, body) = loop {
            let (state, body, _) = get(&b, "/pagina").await;
            if state == "HIT" || std::time::Instant::now() > deadline {
                break (state, body);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert_eq!((state.as_str(), body.as_str()), ("HIT", first.as_str()));
        // revalidateTag em B: A renderiza de novo.
        _app_b.pool.cache().revalidate(&["t".into()], &[]);
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while app_a.pool.cache().get_page("/pagina").is_some() {
            assert!(std::time::Instant::now() < deadline, "não propagou");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let (state, body, _) = get(&a, "/pagina").await;
        assert_eq!(
            (state.as_str(), body.as_str()),
            ("MISS", "<html>/pagina #2</html>")
        );
    }
}
