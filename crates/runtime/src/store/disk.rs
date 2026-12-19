//! L2 em disco: um arquivo por entrada, gravado de forma atômica (arquivo
//! temporário + `rename`), com limite de espaço. No boot a pasta é lida
//! inteira: o que venceu ou está corrompido é apagado, o resto volta para a
//! memória (inclusive as páginas ISR, já comprimidas).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures::future::BoxFuture;
use sha2::{Digest, Sha256};

use super::{CacheStore, Record, StoreError, StoreResult, now_ms};

const EXTENSION: &str = "rrc";

struct Entry {
    file: PathBuf,
    size: u64,
    expires_ms: u64,
    tags: Vec<String>,
}

#[derive(Default)]
struct Index {
    entries: HashMap<String, Entry>,
    tags: HashMap<String, HashSet<String>>,
    total: u64,
    /// Registros lidos no boot, entregues uma vez por [`CacheStore::warm`].
    warm: Vec<(String, Bytes)>,
}

impl Index {
    fn insert(&mut self, key: String, entry: Entry) {
        self.remove(&key);
        for tag in &entry.tags {
            self.tags
                .entry(tag.clone())
                .or_default()
                .insert(key.clone());
        }
        self.total += entry.size;
        self.entries.insert(key, entry);
    }

    fn remove(&mut self, key: &str) -> Option<Entry> {
        let entry = self.entries.remove(key)?;
        self.total = self.total.saturating_sub(entry.size);
        for tag in &entry.tags {
            if let Some(keys) = self.tags.get_mut(tag) {
                keys.remove(key);
                if keys.is_empty() {
                    self.tags.remove(tag);
                }
            }
        }
        Some(entry)
    }
}

struct Inner {
    dir: PathBuf,
    max_bytes: u64,
    index: Mutex<Index>,
}

/// Cache em disco. Barato de clonar.
#[derive(Clone)]
pub struct DiskStore {
    inner: Arc<Inner>,
}

fn file_name(key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let mut name = String::with_capacity(32 + 4);
    for byte in &digest[..16] {
        name.push_str(&format!("{byte:02x}"));
    }
    name.push('.');
    name.push_str(EXTENSION);
    name
}

fn lock(index: &Mutex<Index>) -> std::sync::MutexGuard<'_, Index> {
    index.lock().unwrap_or_else(|e| e.into_inner())
}

impl DiskStore {
    /// Abre (ou cria) a pasta e lê o que já existe. Bloqueia: chame no boot.
    pub fn open(dir: impl Into<PathBuf>, max_bytes: u64) -> StoreResult<Self> {
        let dir = dir.into();
        std::fs::create_dir_all(&dir)
            .map_err(|e| StoreError::new(format!("{}: {e}", dir.display())))?;
        let mut index = Index::default();
        let now = now_ms();
        let read = std::fs::read_dir(&dir)
            .map_err(|e| StoreError::new(format!("{}: {e}", dir.display())))?;
        for item in read.flatten() {
            let path = item.path();
            let name = item.file_name();
            let name = name.to_string_lossy();
            // Sobra de uma escrita interrompida.
            if name.starts_with(".tmp-") {
                let _ = std::fs::remove_file(&path);
                continue;
            }
            if path.extension().and_then(|e| e.to_str()) != Some(EXTENSION) {
                continue;
            }
            let record = std::fs::read(&path)
                .ok()
                .map(Bytes::from)
                .and_then(|bytes| Some((Record::decode(&bytes)?, bytes)));
            let Some((record, bytes)) = record.filter(|(r, _)| !r.expired(now)) else {
                let _ = std::fs::remove_file(&path);
                continue;
            };
            index.insert(
                record.key.clone(),
                Entry {
                    file: path,
                    size: bytes.len() as u64,
                    expires_ms: record.expires_ms,
                    tags: record.tags.clone(),
                },
            );
            index.warm.push((record.key, bytes));
        }
        let store = Self {
            inner: Arc::new(Inner {
                dir,
                max_bytes,
                index: Mutex::new(index),
            }),
        };
        store.inner.evict();
        Ok(store)
    }

    pub fn dir(&self) -> &Path {
        &self.inner.dir
    }

    /// Bytes ocupados pelas entradas (aproximado: só o conteúdo).
    pub fn used_bytes(&self) -> u64 {
        lock(&self.inner.index).total
    }

    fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Inner) -> StoreResult<T> + Send + 'static,
    ) -> BoxFuture<'static, StoreResult<T>> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            tokio::task::spawn_blocking(move || work(&inner))
                .await
                .map_err(StoreError::new)?
        })
    }
}

impl Inner {
    fn write(
        &self,
        key: &str,
        record: &Bytes,
        tags: &[String],
        expires_ms: u64,
    ) -> StoreResult<()> {
        let name = file_name(key);
        let file = self.dir.join(&name);
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp = self
            .dir
            .join(format!(".tmp-{name}-{}-{seq}", std::process::id()));
        std::fs::write(&tmp, record)
            .map_err(|e| StoreError::new(format!("gravando cache: {e}")))?;
        if let Err(e) = std::fs::rename(&tmp, &file) {
            let _ = std::fs::remove_file(&tmp);
            return Err(StoreError::new(format!("gravando cache: {e}")));
        }
        lock(&self.index).insert(
            key.to_owned(),
            Entry {
                file,
                size: record.len() as u64,
                expires_ms,
                tags: tags.to_vec(),
            },
        );
        self.evict();
        Ok(())
    }

    /// Acima do limite, apaga primeiro o que vence antes, até sobrar 10%.
    fn evict(&self) {
        let mut index = lock(&self.index);
        if index.total <= self.max_bytes {
            return;
        }
        let target = self.max_bytes - self.max_bytes / 10;
        let mut order: Vec<(u64, String)> = index
            .entries
            .iter()
            .map(|(key, entry)| (entry.expires_ms, key.clone()))
            .collect();
        order.sort();
        for (_, key) in order {
            if index.total <= target {
                break;
            }
            if let Some(entry) = index.remove(&key) {
                let _ = std::fs::remove_file(entry.file);
            }
        }
    }

    fn remove_keys(&self, keys: impl IntoIterator<Item = String>) {
        let removed: Vec<Entry> = {
            let mut index = lock(&self.index);
            keys.into_iter().filter_map(|k| index.remove(&k)).collect()
        };
        for entry in removed {
            let _ = std::fs::remove_file(entry.file);
        }
    }
}

impl CacheStore for DiskStore {
    fn name(&self) -> &'static str {
        "disk"
    }

    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, StoreResult<Option<Bytes>>> {
        let key = key.to_owned();
        self.blocking(move |inner| {
            let file = {
                let index = lock(&inner.index);
                match index.entries.get(&key) {
                    Some(entry) if entry.expires_ms > now_ms() => entry.file.clone(),
                    Some(_) => {
                        drop(index);
                        inner.remove_keys([key]);
                        return Ok(None);
                    }
                    None => return Ok(None),
                }
            };
            Ok(std::fs::read(file).ok().map(Bytes::from))
        })
    }

    fn set<'a>(
        &'a self,
        key: &'a str,
        record: Bytes,
        ttl: Duration,
        tags: &'a [String],
    ) -> BoxFuture<'a, StoreResult<()>> {
        let key = key.to_owned();
        let tags = tags.to_vec();
        let expires = now_ms().saturating_add(u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX));
        self.blocking(move |inner| inner.write(&key, &record, &tags, expires))
    }

    fn delete<'a>(&'a self, keys: &'a [String]) -> BoxFuture<'a, StoreResult<()>> {
        let keys = keys.to_vec();
        self.blocking(move |inner| {
            inner.remove_keys(keys);
            Ok(())
        })
    }

    fn invalidate<'a>(&'a self, tags: &'a [String]) -> BoxFuture<'a, StoreResult<()>> {
        let tags = tags.to_vec();
        self.blocking(move |inner| {
            let keys: Vec<String> = {
                let index = lock(&inner.index);
                tags.iter()
                    .filter_map(|tag| index.tags.get(tag))
                    .flatten()
                    .cloned()
                    .collect()
            };
            inner.remove_keys(keys);
            Ok(())
        })
    }

    fn scan<'a>(&'a self, prefix: &'a str) -> BoxFuture<'a, StoreResult<Vec<(String, Bytes)>>> {
        let prefix = prefix.to_owned();
        self.blocking(move |inner| {
            let now = now_ms();
            let files: Vec<(String, PathBuf)> = lock(&inner.index)
                .entries
                .iter()
                .filter(|(key, entry)| key.starts_with(&prefix) && entry.expires_ms > now)
                .map(|(key, entry)| (key.clone(), entry.file.clone()))
                .collect();
            Ok(files
                .into_iter()
                .filter_map(|(key, file)| Some((key, Bytes::from(std::fs::read(file).ok()?))))
                .collect())
        })
    }

    fn warm(&self) -> BoxFuture<'_, StoreResult<Vec<(String, Bytes)>>> {
        let warm = std::mem::take(&mut lock(&self.inner.index).warm);
        Box::pin(async move { Ok(warm) })
    }
}

#[cfg(test)]
mod tests {
    use super::super::RecordKind;
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("oxact-disk-{name}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn data(key: &str, value: &str, ttl_ms: u64, tags: &[&str]) -> (Bytes, Vec<String>) {
        let tags: Vec<String> = tags.iter().map(|t| (*t).to_owned()).collect();
        let record = Record {
            key: key.to_owned(),
            tags: tags.clone(),
            expires_ms: now_ms() + ttl_ms,
            build: None,
            kind: RecordKind::Data(Bytes::copy_from_slice(value.as_bytes())),
        };
        (record.encode(), tags)
    }

    #[tokio::test]
    async fn survives_reopen_and_respects_ttl_tags_and_space() {
        let dir = temp_dir("reopen");
        let store = DiskStore::open(&dir, 1 << 20).unwrap();
        let (a, tags_a) = data("data:a", "1", 60_000, &["t"]);
        let (b, tags_b) = data("data:b", "2", 60_000, &[]);
        let (c, tags_c) = data("data:c", "3", 1, &[]);
        store
            .set("data:a", a.clone(), Duration::from_secs(60), &tags_a)
            .await
            .unwrap();
        store
            .set("data:b", b, Duration::from_secs(60), &tags_b)
            .await
            .unwrap();
        store
            .set("data:c", c, Duration::from_millis(1), &tags_c)
            .await
            .unwrap();
        assert_eq!(store.get("data:a").await.unwrap(), Some(a.clone()));
        // Nenhum temporário sobra depois das escritas.
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".tmp-"))
            .count();
        assert_eq!(leftovers, 0);
        std::thread::sleep(Duration::from_millis(5));
        drop(store);

        // Um restart: volta o que não venceu.
        std::fs::write(dir.join(".tmp-meio-gravado"), b"x").unwrap();
        std::fs::write(dir.join("corrompido.rrc"), b"RRC1lixo").unwrap();
        let store = DiskStore::open(&dir, 1 << 20).unwrap();
        let mut warm: Vec<String> = store
            .warm()
            .await
            .unwrap()
            .into_iter()
            .map(|(k, _)| k)
            .collect();
        warm.sort();
        assert_eq!(warm, ["data:a", "data:b"]);
        assert!(!dir.join(".tmp-meio-gravado").exists());
        assert!(!dir.join("corrompido.rrc").exists());

        store.invalidate(&["t".into()]).await.unwrap();
        assert_eq!(store.get("data:a").await.unwrap(), None);
        assert!(store.get("data:b").await.unwrap().is_some());
        store.delete(&["data:b".into()]).await.unwrap();
        assert_eq!(store.get("data:b").await.unwrap(), None);
        assert_eq!(store.used_bytes(), 0);

        // Limite de espaço: o que vence antes sai primeiro.
        let small = DiskStore::open(temp_dir("space"), 400).unwrap();
        for (i, ttl) in [(0, 10_000u64), (1, 20_000), (2, 30_000), (3, 40_000)] {
            let key = format!("data:{i}");
            let (record, tags) = data(&key, &"x".repeat(100), ttl, &[]);
            small
                .set(&key, record, Duration::from_millis(ttl), &tags)
                .await
                .unwrap();
        }
        assert!(small.used_bytes() <= 400);
        assert_eq!(small.get("data:0").await.unwrap(), None);
        assert!(small.get("data:3").await.unwrap().is_some());
        let _ = std::fs::remove_dir_all(small.dir());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
