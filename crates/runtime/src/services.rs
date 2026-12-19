//! Serviços do processo que o código de servidor alcança por ops: as conexões
//! WebSocket (enviar, fechar, tópicos) e a revogação de sessões.
//!
//! O runtime não conhece o servidor HTTP: o pool sobe com os lugares vazios e
//! o servidor os preenche depois (`RenderPool::services()`). Sem
//! implementação, as ops não fazem nada (ex.: o snapshot do build).

use std::sync::{Arc, OnceLock};

use bytes::Bytes;
use deno_core::{OpState, op2};

/// Uma mensagem para uma conexão WebSocket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsMessage {
    Text(String),
    Binary(Bytes),
}

impl WsMessage {
    pub fn len(&self) -> usize {
        match self {
            Self::Text(text) => text.len(),
            Self::Binary(bytes) => bytes.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// As conexões WebSocket do processo (implementadas em `oxact-server`).
pub trait Realtime: Send + Sync + 'static {
    /// `false`: a conexão não existe mais ou a fila dela estourou (ela é
    /// fechada).
    fn send(&self, conn: u64, message: WsMessage) -> bool;
    fn close(&self, conn: u64, code: u16, reason: String);
    fn subscribe(&self, conn: u64, topic: &str) -> bool;
    fn unsubscribe(&self, conn: u64, topic: &str) -> bool;
    /// Para todas as conexões inscritas em `topic`, menos `except`. Devolve
    /// quantas receberam.
    fn publish(&self, topic: &str, message: WsMessage, except: Option<u64>) -> usize;
    fn subscribers(&self, topic: &str) -> usize;
}

/// O que o servidor liga depois de subir o pool. Barato de clonar.
#[derive(Default)]
pub struct Services {
    realtime: OnceLock<Arc<dyn Realtime>>,
    revocations: OnceLock<Arc<dyn oxact_security::RevocationStore>>,
}

impl Services {
    /// Liga as conexões WebSocket. `false` se já havia outra.
    pub fn set_realtime(&self, realtime: Arc<dyn Realtime>) -> bool {
        self.realtime.set(realtime).is_ok()
    }

    /// Liga a lista de revogação de sessões. `false` se já havia outra.
    pub fn set_revocations(&self, store: Arc<dyn oxact_security::RevocationStore>) -> bool {
        self.revocations.set(store).is_ok()
    }

    fn realtime(&self) -> Option<&Arc<dyn Realtime>> {
        self.realtime.get()
    }
}

fn realtime(state: &OpState) -> Option<Arc<dyn Realtime>> {
    state.borrow::<Arc<Services>>().realtime().cloned()
}

#[op2(fast)]
fn op_rr_ws_send_text(state: &mut OpState, #[number] conn: u64, #[string] text: String) -> bool {
    realtime(state).is_some_and(|rt| rt.send(conn, WsMessage::Text(text)))
}

#[op2(fast)]
fn op_rr_ws_send_binary(state: &mut OpState, #[number] conn: u64, #[buffer] data: &[u8]) -> bool {
    realtime(state).is_some_and(|rt| rt.send(conn, WsMessage::Binary(Bytes::copy_from_slice(data))))
}

#[op2(fast)]
fn op_rr_ws_close(
    state: &mut OpState,
    #[number] conn: u64,
    #[smi] code: u32,
    #[string] reason: String,
) {
    if let Some(rt) = realtime(state) {
        rt.close(conn, u16::try_from(code).unwrap_or(1000), reason);
    }
}

#[op2(fast)]
fn op_rr_ws_subscribe(state: &mut OpState, #[number] conn: u64, #[string] topic: &str) -> bool {
    realtime(state).is_some_and(|rt| rt.subscribe(conn, topic))
}

#[op2(fast)]
fn op_rr_ws_unsubscribe(state: &mut OpState, #[number] conn: u64, #[string] topic: &str) -> bool {
    realtime(state).is_some_and(|rt| rt.unsubscribe(conn, topic))
}

/// `except` 0: ninguém de fora (os ids começam em 1).
#[op2(fast)]
#[number]
fn op_rr_ws_publish_text(
    state: &mut OpState,
    #[string] topic: &str,
    #[string] text: String,
    #[number] except: u64,
) -> u64 {
    realtime(state).map_or(0, |rt| {
        rt.publish(
            topic,
            WsMessage::Text(text),
            (except != 0).then_some(except),
        ) as u64
    })
}

#[op2(fast)]
#[number]
fn op_rr_ws_publish_binary(
    state: &mut OpState,
    #[string] topic: &str,
    #[buffer] data: &[u8],
    #[number] except: u64,
) -> u64 {
    realtime(state).map_or(0, |rt| {
        let message = WsMessage::Binary(Bytes::copy_from_slice(data));
        rt.publish(topic, message, (except != 0).then_some(except)) as u64
    })
}

#[op2(fast)]
#[number]
fn op_rr_ws_subscribers(state: &mut OpState, #[string] topic: &str) -> u64 {
    realtime(state).map_or(0, |rt| rt.subscribers(topic) as u64)
}

/// `revokeAllSessions(usuário)`: derruba as sessões abertas até agora.
#[op2(fast)]
fn op_rr_session_revoke_user(state: &mut OpState, #[string] user: &str) -> bool {
    let Some(store) = state.borrow::<Arc<Services>>().revocations.get().cloned() else {
        return false;
    };
    if user.is_empty() {
        return false;
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));
    store.revoke_user(user, now_ms);
    true
}

deno_core::extension!(
    oxact_services,
    deps = [oxact_runtime],
    ops = [
        op_rr_ws_send_text,
        op_rr_ws_send_binary,
        op_rr_ws_close,
        op_rr_ws_subscribe,
        op_rr_ws_unsubscribe,
        op_rr_ws_publish_text,
        op_rr_ws_publish_binary,
        op_rr_ws_subscribers,
        op_rr_session_revoke_user,
    ],
    esm_entry_point = "ext:oxact_services/services.js",
    esm = [dir "js", "services.js"],
    options = { services: Arc<Services> },
    state = |state, options| {
        state.put(options.services);
    },
);
