//! L2 no Redis (ou Valkey) com `fred`. Várias réplicas dividem o cache; as
//! invalidações vão a todas por pub/sub.
//!
//! Chaves, todas sob o prefixo (padrão do protocolo v1):
//! - `<p>:e:<chave>`: o registro, com `PX` igual ao TTL;
//! - `<p>:t:<tag>`: conjunto das chaves com a tag (vence junto com a mais longa);
//! - `<p>:routes:<build>`: hash caminho → parâmetros de query das rotas com
//!   ISR daquele build;
//! - canal `<p>:invalidate`: as mensagens entre réplicas.

use std::time::Duration;

use bytes::Bytes;
use fred::clients::SubscriberClient;
use fred::prelude::*;
use fred::types::{ExpireOptions, SetOptions};
use futures::future::BoxFuture;
use tokio::sync::mpsc;

use super::{CacheStore, Route, StoreError, StoreResult};

pub struct RedisStore {
    client: Client,
    subscriber: SubscriberClient,
    prefix: String,
}

fn err(error: Error) -> StoreError {
    StoreError::new(format!("redis: {error}"))
}

impl RedisStore {
    /// Conecta (`redis://`, `rediss://` com TLS) e assina o canal.
    pub async fn connect(url: &str, prefix: Option<&str>) -> StoreResult<Self> {
        let config = Config::from_url(url).map_err(err)?;
        let mut builder = Builder::from_config(config);
        builder
            .with_connection_config(|c| {
                c.connection_timeout = Duration::from_secs(3);
            })
            .with_performance_config(|c| {
                // Um Redis lento não pode segurar a resposta: o L1 continua.
                c.default_command_timeout = Duration::from_millis(800);
            })
            .set_policy(ReconnectPolicy::new_exponential(0, 100, 5_000, 2));
        let client = builder.build().map_err(err)?;
        let subscriber = builder.build_subscriber_client().map_err(err)?;
        client.init().await.map_err(err)?;
        subscriber.init().await.map_err(err)?;
        // Assina de novo sozinho depois de uma reconexão.
        drop(subscriber.manage_subscriptions());
        let prefix = prefix
            .unwrap_or(oxact_security::V1_NAMESPACE)
            .trim_end_matches(':')
            .to_owned();
        subscriber
            .subscribe(format!("{prefix}:invalidate"))
            .await
            .map_err(err)?;
        Ok(Self {
            client,
            subscriber,
            prefix,
        })
    }

    fn entry(&self, key: &str) -> String {
        format!("{}:e:{key}", self.prefix)
    }

    fn tag(&self, tag: &str) -> String {
        format!("{}:t:{tag}", self.prefix)
    }

    fn channel(&self) -> String {
        format!("{}:invalidate", self.prefix)
    }

    fn named_channel(&self, name: &str) -> String {
        format!("{}:c:{name}", self.prefix)
    }

    fn lock(&self, key: &str) -> String {
        format!("{}:lock:{key}", self.prefix)
    }
}

/// Repassa as mensagens de um canal (o subscriber recebe as de todos).
fn forward(subscriber: &SubscriberClient, channel: String) -> mpsc::Receiver<String> {
    let mut messages = subscriber.message_rx();
    let (tx, rx) = mpsc::channel(1024);
    tokio::spawn(async move {
        loop {
            match messages.recv().await {
                Ok(message) => {
                    if &*message.channel != channel.as_str() {
                        continue;
                    }
                    let Some(text) = message.value.as_string() else {
                        continue;
                    };
                    if tx.send(text).await.is_err() {
                        break;
                    }
                }
                // Atrasou e perdeu mensagens: segue com as próximas.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(perdidas = n, canal = %channel, "redis: mensagens perdidas");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
    rx
}

impl CacheStore for RedisStore {
    fn name(&self) -> &'static str {
        "redis"
    }

    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, StoreResult<Option<Bytes>>> {
        Box::pin(async move {
            let value: Option<Bytes> = self.client.get(self.entry(key)).await.map_err(err)?;
            Ok(value)
        })
    }

    fn set<'a>(
        &'a self,
        key: &'a str,
        record: Bytes,
        ttl: Duration,
        tags: &'a [String],
    ) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async move {
            let ms = i64::try_from(ttl.as_millis()).unwrap_or(i64::MAX).max(1);
            let entry = self.entry(key);
            let pipeline = self.client.pipeline();
            let _: () = pipeline
                .set(&entry, record, Some(Expiration::PX(ms)), None, false)
                .await
                .map_err(err)?;
            for tag in tags {
                let tag = self.tag(tag);
                let _: () = pipeline.sadd(&tag, &entry).await.map_err(err)?;
                // Conjunto novo (sem TTL) ganha o desta entrada; um existente
                // só cresce: vence junto com a entrada mais longa.
                let _: () = pipeline
                    .pexpire(&tag, ms, Some(ExpireOptions::NX))
                    .await
                    .map_err(err)?;
                let _: () = pipeline
                    .pexpire(&tag, ms, Some(ExpireOptions::GT))
                    .await
                    .map_err(err)?;
            }
            let _: Vec<Value> = pipeline.all().await.map_err(err)?;
            Ok(())
        })
    }

    fn delete<'a>(&'a self, keys: &'a [String]) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async move {
            if keys.is_empty() {
                return Ok(());
            }
            let keys: Vec<String> = keys.iter().map(|k| self.entry(k)).collect();
            let _: i64 = self.client.del(keys).await.map_err(err)?;
            Ok(())
        })
    }

    fn invalidate<'a>(&'a self, tags: &'a [String]) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async move {
            for tag in tags {
                let tag = self.tag(tag);
                let members: Vec<String> = self.client.smembers(&tag).await.map_err(err)?;
                let mut doomed = members;
                doomed.push(tag);
                let _: i64 = self.client.del(doomed).await.map_err(err)?;
            }
            Ok(())
        })
    }

    fn routes<'a>(&'a self, build: &'a str) -> BoxFuture<'a, StoreResult<Vec<Route>>> {
        Box::pin(async move {
            let map: std::collections::HashMap<String, String> = self
                .client
                .hgetall(format!("{}:routes:{build}", self.prefix))
                .await
                .map_err(err)?;
            Ok(map
                .into_iter()
                .map(|(path, query)| {
                    let query = query
                        .split(',')
                        .filter(|q| !q.is_empty())
                        .map(str::to_owned)
                        .collect();
                    (path, query)
                })
                .collect())
        })
    }

    fn remember_route<'a>(
        &'a self,
        build: &'a str,
        path: &'a str,
        query: &'a [String],
    ) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async move {
            let _: i64 = self
                .client
                .hset(
                    format!("{}:routes:{build}", self.prefix),
                    (path, query.join(",")),
                )
                .await
                .map_err(err)?;
            Ok(())
        })
    }

    fn publish<'a>(&'a self, message: &'a str) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async move {
            let _: i64 = self
                .client
                .publish(self.channel(), message)
                .await
                .map_err(err)?;
            Ok(())
        })
    }

    fn subscribe(&self) -> Option<mpsc::Receiver<String>> {
        // Só o canal das invalidações: os outros (`publish_to`) têm o seu.
        Some(forward(&self.subscriber, self.channel()))
    }

    fn publish_to<'a>(
        &'a self,
        channel: &'a str,
        message: &'a str,
    ) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async move {
            let _: i64 = self
                .client
                .publish(self.named_channel(channel), message)
                .await
                .map_err(err)?;
            Ok(())
        })
    }

    fn subscribe_to<'a>(
        &'a self,
        channel: &'a str,
    ) -> BoxFuture<'a, StoreResult<Option<mpsc::Receiver<String>>>> {
        Box::pin(async move {
            let name = self.named_channel(channel);
            // O receptor antes do SUBSCRIBE: nada se perde entre os dois.
            let rx = forward(&self.subscriber, name.clone());
            self.subscriber.subscribe(name).await.map_err(err)?;
            Ok(Some(rx))
        })
    }

    fn claim<'a>(
        &'a self,
        key: &'a str,
        ttl: Duration,
    ) -> BoxFuture<'a, StoreResult<Option<bool>>> {
        Box::pin(async move {
            let ms = i64::try_from(ttl.as_millis()).unwrap_or(i64::MAX).max(1);
            let created: Option<String> = self
                .client
                .set(
                    self.lock(key),
                    "1",
                    Some(Expiration::PX(ms)),
                    Some(SetOptions::NX),
                    false,
                )
                .await
                .map_err(err)?;
            Ok(Some(created.is_some()))
        })
    }

    fn release<'a>(&'a self, key: &'a str) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async move {
            let _: i64 = self.client.del(self.lock(key)).await.map_err(err)?;
            Ok(())
        })
    }

    fn scan<'a>(&'a self, prefix: &'a str) -> BoxFuture<'a, StoreResult<Vec<(String, Bytes)>>> {
        Box::pin(async move {
            use futures::StreamExt as _;
            let head = self.entry("");
            let pattern = format!("{}*", self.entry(&escape_glob(prefix)));
            let mut keys = Vec::new();
            let mut stream = std::pin::pin!(self.client.scan_buffered(pattern, Some(500), None));
            while let Some(key) = stream.next().await {
                let key = key.map_err(err)?;
                if let Some(text) = key.as_str() {
                    keys.push(text.to_owned());
                }
            }
            let mut out = Vec::with_capacity(keys.len());
            for chunk in keys.chunks(200) {
                let values: Vec<Option<Bytes>> =
                    self.client.mget(chunk.to_vec()).await.map_err(err)?;
                for (key, value) in chunk.iter().zip(values) {
                    if let Some(value) = value {
                        out.push((key.strip_prefix(&head).unwrap_or(key).to_owned(), value));
                    }
                }
            }
            Ok(out)
        })
    }
}

/// Escapa os curingas do `MATCH` do SCAN.
fn escape_glob(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '*' | '?' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}
