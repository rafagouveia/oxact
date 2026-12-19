//! Fase 15 entre réplicas, sobre o `CacheStore` da Fase 14 (Redis): a lista
//! de revogação de sessões compartilhada (e persistida), a trava do cron
//! (`SET NX PX`) e os tópicos do WebSocket (pub/sub).
//!
//! Sem L2, ou com um L2 sem pub/sub e sem trava (o disco), cada parte cai no
//! comportamento por processo: a lista de revogação em memória (no disco ela
//! também é gravada e volta no boot), o `FileLock`/`LocalLock` do cron e os
//! tópicos locais.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use bytes::Bytes;
use futures::future::BoxFuture;
use oxact_runtime::WsMessage;
use oxact_runtime::cache::Cache;
use oxact_runtime::store::{CacheStore, Record, RecordKind, now_ms};
use oxact_security::V1_NAMESPACE;
use oxact_security::session::Session;
use oxact_security::{MemoryRevocations, RevocationSnapshot, RevocationStore};
use serde::{Deserialize, Serialize};

use crate::cron::{CronClaim, CronLock};
use crate::ws::Hub;

/// Prefixo das chaves da lista de revogação no L2.
fn revocation_prefix() -> String {
    format!("{V1_NAMESPACE}:rv:")
}
const REVOCATION_CHANNEL: &str = "revocations";
const WS_CHANNEL: &str = "ws";

fn now_unix() -> i64 {
    i64::try_from(now_ms() / 1000).unwrap_or(i64::MAX)
}

fn record(key: &str, json: Vec<u8>, until_unix: i64) -> (Bytes, Duration) {
    let expires_ms = u64::try_from(until_unix).unwrap_or(0).saturating_mul(1000);
    let ttl = Duration::from_millis(expires_ms.saturating_sub(now_ms()).max(1));
    let record = Record {
        key: key.to_owned(),
        tags: Vec::new(),
        expires_ms,
        build: None,
        kind: RecordKind::Data(Bytes::from(json)),
    };
    (record.encode(), ttl)
}

// ---------------------------------------------------------------------------
// Revogação de sessões
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "lowercase")]
enum Revoked {
    /// Uma sessão: `sid` e quando ela venceria (s).
    Session { sid: String, until: i64 },
    /// Um usuário: revogado antes de `before` (ms), valendo até `until` (s).
    User {
        user: String,
        before: i64,
        until: i64,
    },
}

#[derive(Serialize, Deserialize)]
struct RevocationMessage {
    o: String,
    #[serde(flatten)]
    entry: Revoked,
}

/// A lista local (a consulta do caminho quente continua síncrona e em
/// memória), espelhada no L2: cada revogação é gravada (sobrevive a restart)
/// e anunciada às outras réplicas.
struct SharedRevocations {
    local: MemoryRevocations,
    store: Arc<dyn CacheStore>,
    origin: String,
    io: tokio::runtime::Handle,
    max_ttl_secs: i64,
}

impl SharedRevocations {
    fn apply(&self, entry: Revoked) {
        match entry {
            Revoked::Session { sid, until } => self.local.revoke_session(&sid, until),
            Revoked::User {
                user,
                before,
                until,
            } => self.local.restore(RevocationSnapshot {
                sessions: Vec::new(),
                users: vec![(user, before, until)],
            }),
        }
    }

    fn share(&self, entry: Revoked) {
        let (key, until) = match &entry {
            Revoked::Session { sid, until } => (format!("{}s:{sid}", revocation_prefix()), *until),
            Revoked::User { user, until, .. } => {
                (format!("{}u:{user}", revocation_prefix()), *until)
            }
        };
        let message = RevocationMessage {
            o: self.origin.clone(),
            entry,
        };
        let Ok(json) = serde_json::to_vec(&message) else {
            return;
        };
        let store = Arc::clone(&self.store);
        self.io.spawn(async move {
            let (bytes, ttl) = record(&key, json.clone(), until);
            if let Err(error) = store.set(&key, bytes, ttl, &[]).await {
                tracing::error!(%error, "revogação: gravando no cache compartilhado");
            }
            let text = String::from_utf8_lossy(&json).into_owned();
            if let Err(error) = store.publish_to(REVOCATION_CHANNEL, &text).await {
                tracing::error!(%error, "revogação: avisando as outras réplicas");
            }
        });
    }
}

impl RevocationStore for SharedRevocations {
    fn revoke_session(&self, sid: &str, expires_at: i64) {
        self.local.revoke_session(sid, expires_at);
        if expires_at > now_unix() {
            self.share(Revoked::Session {
                sid: sid.to_owned(),
                until: expires_at,
            });
        }
    }

    fn revoke_user(&self, user: &str, now_ms: i64) {
        self.local.revoke_user(user, now_ms);
        self.share(Revoked::User {
            user: user.to_owned(),
            before: now_ms,
            until: now_unix().saturating_add(self.max_ttl_secs),
        });
    }

    fn is_revoked(&self, session: &Session, now_unix: i64) -> bool {
        self.local.is_revoked(session, now_unix)
    }

    fn is_empty(&self) -> bool {
        self.local.is_empty()
    }

    fn snapshot(&self, now_unix: i64) -> RevocationSnapshot {
        self.local.snapshot(now_unix)
    }

    fn restore(&self, snapshot: RevocationSnapshot) {
        // Do handoff: a instância antiga já gravou tudo no L2.
        self.local.restore(snapshot);
    }
}

/// A lista de revogação: compartilhada se o cache tiver L2, senão a de
/// memória. Lê do L2 o que está valendo (as revogações sobrevivem a restart).
pub(crate) async fn revocations(
    cache: &Cache,
    max_ttl_secs: i64,
) -> Option<Arc<dyn RevocationStore>> {
    let (store, origin) = cache.shared_store()?;
    let shared = Arc::new(SharedRevocations {
        local: MemoryRevocations::new(max_ttl_secs),
        store: Arc::clone(&store),
        origin,
        io: tokio::runtime::Handle::current(),
        max_ttl_secs,
    });
    // O receptor antes da leitura: nada revogado entre as duas se perde.
    let messages = match store.subscribe_to(REVOCATION_CHANNEL).await {
        Ok(messages) => messages,
        Err(error) => {
            tracing::error!(%error, "revogação: sem o canal das outras réplicas");
            None
        }
    };
    let mut loaded = 0usize;
    match store.scan(&revocation_prefix()).await {
        Ok(entries) => {
            let now = now_ms();
            for (_, bytes) in entries {
                let Some(record) = Record::decode(&bytes).filter(|r| !r.expired(now)) else {
                    continue;
                };
                let RecordKind::Data(json) = record.kind else {
                    continue;
                };
                if let Ok(message) = serde_json::from_slice::<RevocationMessage>(&json) {
                    shared.apply(message.entry);
                    loaded += 1;
                }
            }
        }
        Err(error) => tracing::error!(%error, "revogação: lendo a lista do cache compartilhado"),
    }
    tracing::info!(
        store = store.name(),
        entradas = loaded,
        replicas = messages.is_some(),
        "lista de revogação no cache compartilhado"
    );
    if let Some(mut messages) = messages {
        let weak = Arc::downgrade(&shared);
        tokio::spawn(async move {
            while let Some(text) = messages.recv().await {
                let Some(shared) = weak.upgrade() else { break };
                match serde_json::from_str::<RevocationMessage>(&text) {
                    Ok(message) if message.o != shared.origin => shared.apply(message.entry),
                    Ok(_) => {}
                    Err(error) => tracing::warn!(%error, "revogação: mensagem inválida"),
                }
            }
        });
    }
    Some(shared)
}

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

/// Trava do cron no L2: `SET NX PX` por horário (cada horário roda numa
/// réplica só) e outra enquanto a execução dura (a próxima não começa em
/// outra réplica com esta ainda rodando).
pub(crate) struct StoreLock {
    store: Arc<dyn CacheStore>,
    io: tokio::runtime::Handle,
}

impl StoreLock {
    /// `None`: o L2 não tem trava compartilhada (disco) ou não há L2.
    pub(crate) async fn connect(cache: &Cache) -> Option<Self> {
        let (store, _) = cache.shared_store()?;
        // Sonda: o disco devolve `None` (sem trava entre processos).
        match store
            .claim(
                &format!("{V1_NAMESPACE}:cron:probe"),
                Duration::from_millis(1),
            )
            .await
        {
            Ok(Some(_)) => Some(Self {
                store,
                io: tokio::runtime::Handle::current(),
            }),
            Ok(None) => None,
            Err(error) => {
                tracing::error!(%error, "cron: trava no cache compartilhado indisponível");
                None
            }
        }
    }
}

struct Release {
    store: Arc<dyn CacheStore>,
    io: tokio::runtime::Handle,
    key: String,
}

impl Drop for Release {
    fn drop(&mut self) {
        let store = Arc::clone(&self.store);
        let key = std::mem::take(&mut self.key);
        self.io.spawn(async move {
            if let Err(error) = store.release(&key).await {
                tracing::warn!(%error, "cron: soltando a trava");
            }
        });
    }
}

impl CronLock for StoreLock {
    fn claim<'a>(
        &'a self,
        task: &'a str,
        tick: i64,
        timeout: Duration,
    ) -> BoxFuture<'a, Option<CronClaim>> {
        Box::pin(async move {
            // O horário: vale um dia (basta passar dos relógios fora de sincronia).
            let slot = format!("{V1_NAMESPACE}:cron:{task}:{tick}");
            match self.store.claim(&slot, Duration::from_secs(86_400)).await {
                Ok(Some(true)) => {}
                Ok(_) => return None,
                Err(error) => {
                    // Sem o Redis não dá para saber se outra réplica rodou:
                    // pula (melhor perder um horário que rodar duas vezes).
                    tracing::error!(%error, task, "cron: trava indisponível; horário pulado");
                    return None;
                }
            }
            let running = format!("{V1_NAMESPACE}:cron:{task}:running");
            match self
                .store
                .claim(&running, timeout + Duration::from_secs(5))
                .await
            {
                Ok(Some(true)) => Some(CronClaim::new(Release {
                    store: Arc::clone(&self.store),
                    io: self.io.clone(),
                    key: running,
                })),
                _ => {
                    tracing::warn!(task, "cron: ainda rodando em outra réplica; horário pulado");
                    None
                }
            }
        })
    }
}

// ---------------------------------------------------------------------------
// Tópicos do WebSocket
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct WsPublish {
    o: String,
    t: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    s: Option<String>,
    /// Binário em base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    b: Option<String>,
}

/// Leva o `publish` de um tópico às outras réplicas.
pub(crate) struct WsBus {
    store: Arc<dyn CacheStore>,
    origin: String,
    io: tokio::runtime::Handle,
}

impl WsBus {
    pub(crate) fn send(&self, topic: &str, message: &WsMessage) {
        let (s, b) = match message {
            WsMessage::Text(text) => (Some(text.clone()), None),
            WsMessage::Binary(bytes) => (
                None,
                Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
            ),
        };
        let Ok(text) = serde_json::to_string(&WsPublish {
            o: self.origin.clone(),
            t: topic.to_owned(),
            s,
            b,
        }) else {
            return;
        };
        let store = Arc::clone(&self.store);
        self.io.spawn(async move {
            if let Err(error) = store.publish_to(WS_CHANNEL, &text).await {
                tracing::warn!(%error, "ws: publish para as outras réplicas falhou");
            }
        });
    }
}

/// Liga os tópicos do hub às outras réplicas, se o L2 tiver pub/sub.
pub(crate) async fn connect_ws(hub: &Arc<Hub>, cache: &Cache) {
    let Some((store, origin)) = cache.shared_store() else {
        return;
    };
    let mut messages = match store.subscribe_to(WS_CHANNEL).await {
        Ok(Some(messages)) => messages,
        Ok(None) => return,
        Err(error) => {
            tracing::error!(%error, "ws: sem o canal das outras réplicas");
            return;
        }
    };
    hub.set_bus(WsBus {
        store,
        origin: origin.clone(),
        io: tokio::runtime::Handle::current(),
    });
    tracing::info!("tópicos do WebSocket entre réplicas (pub/sub do cache)");
    let weak = Arc::downgrade(hub);
    tokio::spawn(async move {
        while let Some(text) = messages.recv().await {
            let Some(hub) = weak.upgrade() else { break };
            let Ok(message) = serde_json::from_str::<WsPublish>(&text) else {
                continue;
            };
            if message.o == origin {
                continue;
            }
            let payload = match (message.s, message.b) {
                (Some(text), _) => WsMessage::Text(text),
                (None, Some(b64)) => match base64::engine::general_purpose::STANDARD.decode(b64) {
                    Ok(bytes) => WsMessage::Binary(bytes.into()),
                    Err(_) => continue,
                },
                (None, None) => continue,
            };
            hub.publish_local(&message.t, payload, None);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache_store::CacheOptions;
    use crate::config::{CacheSection, RedisSection};
    use oxact_runtime::Realtime as _;

    async fn redis_cache(prefix: &str) -> Option<Arc<Cache>> {
        let Ok(url) = std::env::var("OXACT_TEST_REDIS_URL") else {
            eprintln!("OXACT_TEST_REDIS_URL ausente: teste do Redis pulado");
            return None;
        };
        let options = CacheOptions {
            redis_url: Some(url),
            ..CacheOptions::default()
        };
        let section = CacheSection {
            redis: Some(RedisSection {
                url: None,
                prefix: Some(prefix.to_owned()),
            }),
            ..CacheSection::default()
        };
        Some(
            crate::cache_store::build(&options, &section, "build")
                .await
                .unwrap(),
        )
    }

    async fn eventually(mut check: impl FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            if check() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        check()
    }

    fn session(user: &str, sid: &str, iat: i64) -> Session {
        Session {
            user: user.into(),
            expires_at: now_unix() + 3600,
            sid: Some(sid.into()),
            iat: Some(iat),
            ..Default::default()
        }
    }

    /// Duas réplicas no mesmo Redis: a revogação de uma vale na outra na
    /// hora (pub/sub) e numa réplica que sobe depois (lida do Redis).
    #[cfg(feature = "redis")]
    #[tokio::test(flavor = "multi_thread")]
    async fn revocations_are_shared_and_survive_restart() {
        let prefix = format!("rr-rv-{}", std::process::id());
        let Some(cache_a) = redis_cache(&prefix).await else {
            return;
        };
        let cache_b = redis_cache(&prefix).await.unwrap();
        let a = revocations(&cache_a, 3600).await.expect("com Redis");
        let b = revocations(&cache_b, 3600).await.unwrap();
        let now = now_unix();
        let old = now_ms() as i64 - 10;
        a.revoke_session("s1", now + 600);
        b.revoke_user("bia", now_ms() as i64);
        assert!(eventually(|| b.is_revoked(&session("x", "s1", old), now_unix())).await);
        assert!(eventually(|| a.is_revoked(&session("bia", "s9", old), now_unix())).await);
        assert!(!a.is_revoked(&session("ana", "s2", old), now_unix()));
        // Outra instância (um restart): lê do Redis.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let cache_c = redis_cache(&prefix).await.unwrap();
        let c = revocations(&cache_c, 3600).await.unwrap();
        assert!(c.is_revoked(&session("x", "s1", old), now_unix()));
        assert!(c.is_revoked(&session("bia", "s3", old), now_unix()));
        // Login depois do revokeAll vale em todas.
        assert!(!c.is_revoked(&session("bia", "s4", now_ms() as i64 + 1), now_unix()));
    }

    /// `SET NX PX`: cada horário numa réplica só, e a próxima execução não
    /// começa em outra réplica enquanto esta roda.
    #[cfg(feature = "redis")]
    #[tokio::test(flavor = "multi_thread")]
    async fn cron_lock_is_shared() {
        let prefix = format!("rr-cron-{}", std::process::id());
        let Some(cache_a) = redis_cache(&prefix).await else {
            return;
        };
        let cache_b = redis_cache(&prefix).await.unwrap();
        let a = StoreLock::connect(&cache_a).await.expect("Redis tem trava");
        let b = StoreLock::connect(&cache_b).await.unwrap();
        let timeout = Duration::from_secs(30);
        let running = a.claim("limpar", 100, timeout).await.expect("A pega o 100");
        assert!(
            b.claim("limpar", 100, timeout).await.is_none(),
            "o 100 já é de A"
        );
        // O 160 é novo, mas A ainda roda: B pula.
        assert!(b.claim("limpar", 160, timeout).await.is_none());
        drop(running);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(b.claim("limpar", 220, timeout).await.is_some());
        // Outra tarefa é independente.
        assert!(a.claim("outra", 100, timeout).await.is_some());
        // Disco não tem trava entre processos.
        let dir = std::env::temp_dir().join(format!("rr-cron-disk-{}", std::process::id()));
        let disk = crate::cache_store::build(
            &CacheOptions {
                dir: Some(dir.clone()),
                ..CacheOptions::default()
            },
            &CacheSection::default(),
            "build",
        )
        .await
        .unwrap();
        assert!(StoreLock::connect(&disk).await.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// O `publish` de um tópico chega às conexões da outra réplica.
    #[cfg(feature = "redis")]
    #[tokio::test(flavor = "multi_thread")]
    async fn websocket_topics_cross_replicas() {
        let prefix = format!("rr-ws-{}", std::process::id());
        let Some(cache_a) = redis_cache(&prefix).await else {
            return;
        };
        let cache_b = redis_cache(&prefix).await.unwrap();
        let (hub_a, hub_b) = (Hub::new(), Hub::new());
        connect_ws(&hub_a, &cache_a).await;
        connect_ws(&hub_b, &cache_b).await;
        let options = crate::ws::WsOptions::default();
        let ip: std::net::IpAddr = [127, 0, 0, 1].into();
        let (slot_a, mut rx_a) = hub_a.test_connection("chat", ip, &options);
        let (slot_b, mut rx_b) = hub_b.test_connection("chat", ip, &options);
        assert!(hub_a.subscribe(slot_a, "sala"));
        assert!(hub_b.subscribe(slot_b, "sala"));
        hub_a.publish("sala", WsMessage::Text("oi".into()), Some(slot_a));
        let received = tokio::time::timeout(Duration::from_secs(3), rx_b.recv())
            .await
            .expect("chegou em B")
            .expect("canal aberto");
        assert_eq!(received, WsMessage::Text("oi".into()));
        // Quem publicou não recebe de volta (nem pelo Redis).
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(rx_a.try_recv().is_err());
        hub_b.publish(
            "sala",
            WsMessage::Binary(Bytes::from_static(b"\x01\x02")),
            None,
        );
        let received = tokio::time::timeout(Duration::from_secs(3), rx_a.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(received, WsMessage::Binary(Bytes::from_static(b"\x01\x02")));
    }
}
