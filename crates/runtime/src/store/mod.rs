//! `CacheStore`: a camada persistente ou compartilhada (L2) atrás do cache em
//! memória (L1, moka). O padrão é não ter L2 (só memória, como antes). Com
//! Redis, várias réplicas dividem o cache e as invalidações chegam a todas
//! por pub/sub; com disco, o cache (inclusive as páginas ISR já comprimidas)
//! sobrevive a um restart.
//!
//! O store só guarda bytes opacos: o registro é montado e lido por
//! [`Record`]. As escritas saem de uma fila única (ordem preservada) no
//! runtime de IO; o isolate nunca espera o store numa escrita.

pub mod disk;
#[cfg(feature = "redis")]
pub mod redis;

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::{Bytes, BytesMut};
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct StoreError(pub String);

impl StoreError {
    pub fn new(message: impl std::fmt::Display) -> Self {
        Self(message.to_string())
    }
}

pub type StoreResult<T> = Result<T, StoreError>;

/// Uma rota com ISR e os parâmetros de query da chave (`Isr::known`).
pub type Route = (String, Vec<String>);

/// L2 do cache compartilhado. Implementações: [`disk::DiskStore`] e
/// [`redis::RedisStore`] (feature `redis`).
pub trait CacheStore: Send + Sync + 'static {
    fn name(&self) -> &'static str;

    /// O registro da chave, se existir e não tiver vencido.
    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, StoreResult<Option<Bytes>>>;

    /// Grava (substitui) o registro, que vence em `ttl`, indexado pelas tags.
    fn set<'a>(
        &'a self,
        key: &'a str,
        record: Bytes,
        ttl: Duration,
        tags: &'a [String],
    ) -> BoxFuture<'a, StoreResult<()>>;

    fn delete<'a>(&'a self, keys: &'a [String]) -> BoxFuture<'a, StoreResult<()>>;

    /// Apaga tudo que tem alguma das tags (as de caminho são `path:/x`).
    fn invalidate<'a>(&'a self, tags: &'a [String]) -> BoxFuture<'a, StoreResult<()>>;

    /// Registros que voltam para a memória no boot (disco). O Redis não
    /// devolve nada: a memória enche sob demanda.
    fn warm(&self) -> BoxFuture<'_, StoreResult<Vec<(String, Bytes)>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    /// Rotas com ISR que alguma réplica do mesmo `build` já viu (o disco
    /// não guarda: o cache as tira das páginas restauradas).
    fn routes<'a>(&'a self, _build: &'a str) -> BoxFuture<'a, StoreResult<Vec<Route>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn remember_route<'a>(
        &'a self,
        _build: &'a str,
        _path: &'a str,
        _query: &'a [String],
    ) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async { Ok(()) })
    }

    /// Manda uma mensagem às outras réplicas (pub/sub).
    fn publish<'a>(&'a self, _message: &'a str) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async { Ok(()) })
    }

    /// Mensagens das outras réplicas (inclusive as próprias: quem recebe
    /// descarta pela origem). `None`: o store não tem pub/sub.
    fn subscribe(&self) -> Option<tokio::sync::mpsc::Receiver<String>> {
        None
    }

    // Fase 15: o que WebSocket, revogação de sessão e cron usam entre
    // réplicas. Sem suporte (memória e disco), ficam por processo.

    /// Manda `message` num canal próprio (`ws`, `revocations`), separado do
    /// das invalidações do cache.
    fn publish_to<'a>(
        &'a self,
        _channel: &'a str,
        _message: &'a str,
    ) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async { Ok(()) })
    }

    /// Mensagens de um canal próprio. `Ok(None)`: o store não tem pub/sub.
    fn subscribe_to<'a>(
        &'a self,
        _channel: &'a str,
    ) -> BoxFuture<'a, StoreResult<Option<tokio::sync::mpsc::Receiver<String>>>> {
        Box::pin(async { Ok(None) })
    }

    /// `SET NX PX`: `Some(true)` se esta chamada criou a trava `key`, que
    /// some sozinha em `ttl`. `None`: o store não tem trava compartilhada.
    fn claim<'a>(
        &'a self,
        _key: &'a str,
        _ttl: Duration,
    ) -> BoxFuture<'a, StoreResult<Option<bool>>> {
        Box::pin(async { Ok(None) })
    }

    /// Solta uma trava de [`claim`](Self::claim).
    fn release<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, StoreResult<()>> {
        Box::pin(async { Ok(()) })
    }

    /// Os registros (de `set`) cuja chave começa com `prefix`, não vencidos:
    /// reconstruir um estado no boot (ex.: a lista de revogação).
    fn scan<'a>(&'a self, _prefix: &'a str) -> BoxFuture<'a, StoreResult<Vec<(String, Bytes)>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

/// Milissegundos desde 1970 (os registros guardam hora de parede: o
/// `Instant` não sobrevive a um restart nem cruza réplicas).
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

const MAGIC: &[u8; 4] = b"RRC1";

/// Metadados de uma página ISR no registro.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageMeta {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub etag: String,
    /// Quando foi renderizada (ms desde 1970).
    pub created_ms: u64,
    pub revalidate_ms: u64,
    /// Parâmetros de query da chave (`cache.query` da rota).
    #[serde(default)]
    pub query: Vec<String>,
    pub body: usize,
    pub brotli: Option<usize>,
    pub gzip: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Header {
    key: String,
    tags: Vec<String>,
    /// Depois disso o registro não vale mais (ms desde 1970).
    expires_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    build: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<PageMeta>,
}

/// Um registro do L2: dado de `cache.set` ou página ISR.
#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub key: String,
    pub tags: Vec<String>,
    pub expires_ms: u64,
    /// Build que gerou o HTML (páginas e `<Cached>`): o de outro build
    /// aponta para JS e CSS que já não existem e é ignorado.
    pub build: Option<String>,
    pub kind: RecordKind,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RecordKind {
    Data(Bytes),
    Page {
        meta: PageMeta,
        body: Bytes,
        brotli: Option<Bytes>,
        gzip: Option<Bytes>,
    },
}

impl Record {
    pub fn expired(&self, now_ms: u64) -> bool {
        self.expires_ms <= now_ms
    }

    pub fn ttl(&self, now_ms: u64) -> Duration {
        Duration::from_millis(self.expires_ms.saturating_sub(now_ms))
    }

    /// `RRC1`, tamanho do cabeçalho (u32 LE), cabeçalho JSON e os bytes.
    pub fn encode(&self) -> Bytes {
        let mut header = Header {
            key: self.key.clone(),
            tags: self.tags.clone(),
            expires_ms: self.expires_ms,
            build: self.build.clone(),
            page: None,
        };
        let payload: Vec<&Bytes> = match &self.kind {
            RecordKind::Data(json) => vec![json],
            RecordKind::Page {
                meta,
                body,
                brotli,
                gzip,
            } => {
                let mut meta = meta.clone();
                meta.body = body.len();
                meta.brotli = brotli.as_ref().map(Bytes::len);
                meta.gzip = gzip.as_ref().map(Bytes::len);
                header.page = Some(meta);
                [Some(body), brotli.as_ref(), gzip.as_ref()]
                    .into_iter()
                    .flatten()
                    .collect()
            }
        };
        let header = serde_json::to_vec(&header).unwrap_or_default();
        let size = payload.iter().map(|b| b.len()).sum::<usize>();
        let mut out = BytesMut::with_capacity(8 + header.len() + size);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&u32::try_from(header.len()).unwrap_or(0).to_le_bytes());
        out.extend_from_slice(&header);
        for part in payload {
            out.extend_from_slice(part);
        }
        out.freeze()
    }

    /// `None` se o registro estiver truncado ou corrompido.
    pub fn decode(bytes: &Bytes) -> Option<Self> {
        if bytes.len() < 8 || &bytes[..4] != MAGIC {
            return None;
        }
        let len = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
        let rest = 8usize.checked_add(len)?;
        let header: Header = serde_json::from_slice(bytes.get(8..rest)?).ok()?;
        let payload = bytes.slice(rest..);
        let kind = match header.page {
            None => RecordKind::Data(payload),
            Some(meta) => {
                let mut at = 0usize;
                let mut take = |len: usize| {
                    let end = at.checked_add(len)?;
                    let part = payload.get(at..end).map(|_| payload.slice(at..end));
                    at = end;
                    part
                };
                let body = take(meta.body)?;
                let brotli = match meta.brotli {
                    Some(len) => Some(take(len)?),
                    None => None,
                };
                let gzip = match meta.gzip {
                    Some(len) => Some(take(len)?),
                    None => None,
                };
                if at != payload.len() {
                    return None;
                }
                RecordKind::Page {
                    meta,
                    body,
                    brotli,
                    gzip,
                }
            }
        };
        if let RecordKind::Data(json) = &kind
            && std::str::from_utf8(json).is_err()
        {
            return None;
        }
        Some(Self {
            key: header.key,
            tags: header.tags,
            expires_ms: header.expires_ms,
            build: header.build,
            kind,
        })
    }
}

/// Mensagem de pub/sub entre réplicas.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Message {
    /// Réplica que mandou (quem recebe a própria mensagem a ignora).
    #[serde(rename = "o")]
    pub origin: String,
    /// Tags invalidadas (`revalidateTag`; `path:/x` para `revalidatePath`).
    #[serde(rename = "t", default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Chaves que mudaram ou foram apagadas: a cópia local sai.
    #[serde(rename = "k", default, skip_serializing_if = "Vec::is_empty")]
    pub keys: Vec<String>,
    /// Rotas com ISR descobertas, do build `build`.
    #[serde(rename = "r", default, skip_serializing_if = "Vec::is_empty")]
    pub routes: Vec<Route>,
    #[serde(rename = "b", default, skip_serializing_if = "Option::is_none")]
    pub build: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_roundtrip() {
        let data = Record {
            key: "data:a".into(),
            tags: vec!["t".into()],
            expires_ms: 99,
            build: None,
            kind: RecordKind::Data(Bytes::from_static(b"{\"x\":1}")),
        };
        assert_eq!(Record::decode(&data.encode()), Some(data));

        let page = Record {
            key: "page:/blog?p=1".into(),
            tags: vec!["path:/blog".into()],
            expires_ms: 1_000,
            build: Some("b1".into()),
            kind: RecordKind::Page {
                meta: PageMeta {
                    status: 200,
                    headers: vec![("cache-control".into(), "s-maxage=60".into())],
                    etag: "\"abc\"".into(),
                    created_ms: 10,
                    revalidate_ms: 60_000,
                    query: vec!["p".into()],
                    body: 6,
                    brotli: None,
                    gzip: Some(3),
                },
                body: Bytes::from_static(b"<html>"),
                brotli: None,
                gzip: Some(Bytes::from_static(b"gz!")),
            },
        };
        let encoded = page.encode();
        assert_eq!(Record::decode(&encoded), Some(page));
        assert_eq!(Record::decode(&encoded.slice(..encoded.len() - 1)), None);
        assert_eq!(Record::decode(&Bytes::from_static(b"lixo")), None);
    }
}
