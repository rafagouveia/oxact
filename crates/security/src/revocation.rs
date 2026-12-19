//! Revogação de sessões: `session.revoke()` derruba uma sessão,
//! `revokeAll(usuário)` derruba todas as que o usuário abriu até agora.
//!
//! O cookie continua sem estado: a lista guarda só o que foi revogado, e cada
//! entrada vive o tempo que a sessão revogada ainda viveria (depois disso o
//! cookie expira sozinho). A consulta é síncrona e local (o caminho quente lê
//! a sessão em toda requisição); um armazenamento compartilhado entre réplicas
//! (o `CacheStore` com Redis) entra por [`RevocationStore`], espelhando a lista
//! na memória de cada processo.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

use crate::session::Session;

/// Onde as revogações ficam. A implementação padrão é [`MemoryRevocations`].
pub trait RevocationStore: Send + Sync + 'static {
    /// Revoga a sessão `sid`, que expiraria em `expires_at` (segundos Unix).
    fn revoke_session(&self, sid: &str, expires_at: i64);
    /// Revoga as sessões de `user` emitidas antes de `now_ms` (milissegundos
    /// Unix). Vale pelo tempo de vida máximo de uma sessão.
    fn revoke_user(&self, user: &str, now_ms: i64);
    /// A sessão foi revogada? `now_unix` em segundos.
    fn is_revoked(&self, session: &Session, now_unix: i64) -> bool;
    /// Nada revogado: o caminho quente pula a consulta.
    fn is_empty(&self) -> bool;
    /// O que está valendo, para passar à instância nova num restart sem
    /// downtime.
    fn snapshot(&self, now_unix: i64) -> RevocationSnapshot;
    /// Acrescenta o que outra instância revogou.
    fn restore(&self, snapshot: RevocationSnapshot);
}

/// Revogações em vigor (JSON no handoff).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RevocationSnapshot {
    /// `[sid, expira em (s)]`.
    pub sessions: Vec<(String, i64)>,
    /// `[usuário, revogado antes de (ms), vale até (s)]`.
    pub users: Vec<(String, i64, i64)>,
}

#[derive(Default)]
struct Inner {
    sessions: HashMap<String, i64>,
    /// Usuário → (antes de, em ms; vale até, em s).
    users: HashMap<String, (i64, i64)>,
    /// Inserções desde a última limpeza.
    since_purge: usize,
}

impl Inner {
    fn purge(&mut self, now_unix: i64) {
        self.sessions.retain(|_, until| *until > now_unix);
        self.users.retain(|_, (_, until)| *until > now_unix);
        self.since_purge = 0;
    }
}

/// Lista em memória, com expiração. Cabe no processo: só código de servidor
/// revoga (nada que um visitante faça cria uma entrada).
pub struct MemoryRevocations {
    inner: Mutex<Inner>,
    empty: AtomicBool,
    /// Tempo de vida máximo de uma sessão (segundos): quanto dura um
    /// `revokeAll`.
    max_ttl_secs: i64,
}

impl MemoryRevocations {
    pub fn new(max_ttl_secs: i64) -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
            empty: AtomicBool::new(true),
            max_ttl_secs: max_ttl_secs.max(1),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn inserted(&self, inner: &mut Inner, now_unix: i64) {
        inner.since_purge += 1;
        if inner.since_purge >= 1024 {
            inner.purge(now_unix);
        }
        self.empty.store(
            inner.sessions.is_empty() && inner.users.is_empty(),
            Ordering::Release,
        );
    }
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

impl RevocationStore for MemoryRevocations {
    fn revoke_session(&self, sid: &str, expires_at: i64) {
        let now = now_unix();
        if expires_at <= now {
            return;
        }
        let mut inner = self.lock();
        inner.sessions.insert(sid.to_owned(), expires_at);
        self.inserted(&mut inner, now);
    }

    fn revoke_user(&self, user: &str, now_ms: i64) {
        let now = now_unix();
        let until = now.saturating_add(self.max_ttl_secs);
        let mut inner = self.lock();
        let entry = inner
            .users
            .entry(user.to_owned())
            .or_insert((now_ms, until));
        entry.0 = entry.0.max(now_ms);
        entry.1 = entry.1.max(until);
        self.inserted(&mut inner, now);
    }

    fn is_revoked(&self, session: &Session, now_unix: i64) -> bool {
        if self.is_empty() {
            return false;
        }
        let inner = self.lock();
        if let Some(sid) = &session.sid
            && inner
                .sessions
                .get(sid)
                .is_some_and(|until| *until > now_unix)
        {
            return true;
        }
        // Sem `iat` (cookie antigo): emitida antes de qualquer revokeAll.
        inner
            .users
            .get(&session.user)
            .is_some_and(|(before, until)| *until > now_unix && session.iat.unwrap_or(0) < *before)
    }

    fn is_empty(&self) -> bool {
        self.empty.load(Ordering::Acquire)
    }

    fn snapshot(&self, now_unix: i64) -> RevocationSnapshot {
        let mut inner = self.lock();
        inner.purge(now_unix);
        RevocationSnapshot {
            sessions: inner
                .sessions
                .iter()
                .map(|(sid, until)| (sid.clone(), *until))
                .collect(),
            users: inner
                .users
                .iter()
                .map(|(user, (before, until))| (user.clone(), *before, *until))
                .collect(),
        }
    }

    fn restore(&self, snapshot: RevocationSnapshot) {
        let now = now_unix();
        let mut inner = self.lock();
        for (sid, until) in snapshot.sessions {
            if until > now {
                let entry = inner.sessions.entry(sid).or_insert(until);
                *entry = (*entry).max(until);
            }
        }
        for (user, before, until) in snapshot.users {
            if until > now {
                let entry = inner.users.entry(user).or_insert((before, until));
                entry.0 = entry.0.max(before);
                entry.1 = entry.1.max(until);
            }
        }
        self.inserted(&mut inner, now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(user: &str, sid: &str, iat: i64) -> Session {
        Session {
            user: user.into(),
            expires_at: now_unix() + 3600,
            sid: Some(sid.into()),
            iat: Some(iat),
            ..Default::default()
        }
    }

    #[test]
    fn revokes_one_session() {
        let store = MemoryRevocations::new(3600);
        assert!(store.is_empty());
        let a = session("ana", "s1", 1);
        let b = session("ana", "s2", 1);
        store.revoke_session("s1", a.expires_at);
        assert!(!store.is_empty());
        let now = now_unix();
        assert!(store.is_revoked(&a, now));
        assert!(!store.is_revoked(&b, now));
        // Depois de expirar, a entrada não vale mais (o cookie também não).
        assert!(!store.is_revoked(&a, a.expires_at));
        // Sessão já expirada nem entra.
        store.revoke_session("velha", now - 1);
        assert_eq!(store.snapshot(now).sessions.len(), 1);
    }

    #[test]
    fn revoke_all_kills_sessions_issued_before() {
        let store = MemoryRevocations::new(3600);
        let now = now_unix();
        let before = session("ana", "s1", 1_000);
        let other_user = session("bia", "s2", 1_000);
        store.revoke_user("ana", 2_000);
        assert!(store.is_revoked(&before, now));
        assert!(!store.is_revoked(&other_user, now));
        // Login depois do revokeAll (mesmo milissegundo inclusive) vale.
        assert!(!store.is_revoked(&session("ana", "s3", 2_000), now));
        // Cookie sem iat (formato antigo) conta como emitido antes.
        let legacy = Session {
            iat: None,
            ..session("ana", "s4", 0)
        };
        assert!(store.is_revoked(&legacy, now));
        // Um revokeAll mais antigo não desfaz o mais novo.
        store.revoke_user("ana", 1_500);
        assert!(store.is_revoked(&session("ana", "s5", 1_800), now));
        // Some depois do tempo de vida máximo.
        assert!(!store.is_revoked(&before, now + 3601));
    }

    #[test]
    fn snapshot_roundtrip() {
        let a = MemoryRevocations::new(3600);
        let now = now_unix();
        a.revoke_session("s1", now + 60);
        a.revoke_user("ana", 5_000);
        let snapshot = a.snapshot(now);
        let json = serde_json::to_string(&snapshot).unwrap();
        let b = MemoryRevocations::new(3600);
        assert!(b.is_empty());
        b.restore(serde_json::from_str(&json).unwrap());
        assert!(!b.is_empty());
        assert!(b.is_revoked(&session("x", "s1", 9_999_999), now));
        assert!(b.is_revoked(&session("ana", "s9", 4_000), now));
        assert_eq!(b.snapshot(now), snapshot);
    }
}
