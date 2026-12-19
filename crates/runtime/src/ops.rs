//! Ops: as únicas portas do JS para o Rust neste isolate.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use bytes::Bytes;
use deno_core::{JsBuffer, OpState, op2};
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::{RenderError, RenderEvent};

pub(crate) struct Render {
    pub tx: mpsc::Sender<RenderEvent>,
    pub deadline: Instant,
    /// Span desta renderização (telemetria ligada e requisição rastreada).
    pub span: Option<tracing::Span>,
    /// O JS chamou `after()` durante esta renderização.
    pub after: bool,
}

/// Um lote de `after()` rodando no isolate.
pub(crate) struct AfterRun {
    /// A requisição (o mesmo id da renderização).
    pub scope: u32,
    pub deadline: Instant,
    pub span: Option<tracing::Span>,
}

/// Lote de `after()` pronto para rodar (a resposta já saiu inteira): a
/// requisição e o pai do span do lote.
pub(crate) type AfterReady = (u32, Option<oxact_telemetry::Parent>);

/// Renderizações em andamento neste isolate, por id.
pub(crate) struct Inflight {
    pub renders: HashMap<u32, Render>,
    /// Contador compartilhado com o pool para o despacho por carga.
    pub load: Arc<AtomicUsize>,
    /// Avisa o laço do isolate que um lote de `after()` pode rodar.
    pub after_ready: Option<mpsc::UnboundedSender<AfterReady>>,
    /// Lotes de `after()` rodando agora, pelo id do lote.
    pub afters: HashMap<u32, AfterRun>,
    pub next_after: u32,
    /// Lotes esperando a resposta terminar ou rodando: o isolate não encerra
    /// (shutdown) antes de eles acabarem ou estourarem o tempo.
    pub after_pending: usize,
}

impl Inflight {
    pub fn new(load: Arc<AtomicUsize>) -> Self {
        Self {
            renders: HashMap::new(),
            load,
            after_ready: None,
            afters: HashMap::new(),
            next_after: 0,
            after_pending: 0,
        }
    }

    /// O span ativo da requisição `id` (renderização ou `after()`).
    pub fn span_of(&self, id: u32) -> Option<tracing::Span> {
        match self.renders.get(&id) {
            Some(render) => render.span.clone(),
            None => self
                .afters
                .values()
                .find(|run| run.scope == id)
                .and_then(|run| run.span.clone()),
        }
    }

    /// Agenda o lote de `after()` de `id` para quando `tx` fechar (o lado
    /// HTTP soltou a resposta: último byte enviado ou cliente foi embora).
    pub fn schedule_after(
        &mut self,
        id: u32,
        tx: Option<mpsc::Sender<RenderEvent>>,
        span: Option<oxact_telemetry::Parent>,
    ) {
        let Some(ready) = self.after_ready.clone() else {
            return;
        };
        self.after_pending += 1;
        match tx {
            Some(tx) => {
                tokio::spawn(async move {
                    tx.closed().await;
                    let _ = ready.send((id, span));
                });
            }
            None => {
                let _ = ready.send((id, span));
            }
        }
    }

    /// Encerra a renderização `id` e entrega o resultado ao lado HTTP.
    pub fn finish(&mut self, id: u32, result: Result<(), RenderError>) -> bool {
        let Some(render) = self.renders.remove(&id) else {
            return false;
        };
        self.load.fetch_sub(1, Ordering::Relaxed);
        if let (Some(span), Err(error)) = (&render.span, &result) {
            oxact_telemetry::record_error(span, &error.0);
        }
        let event = RenderEvent::End(result);
        // Só o contexto do span: o da renderização termina agora, não
        // depois do `after()`.
        let after = render
            .after
            .then(|| render.span.as_ref().map(oxact_telemetry::parent_of));
        match render.tx.try_send(event) {
            Ok(()) => {
                if let Some(span) = after {
                    self.schedule_after(id, Some(render.tx), span);
                }
            }
            Err(mpsc::error::TrySendError::Full(event)) => {
                // Buffer cheio: entrega o fim assim que o cliente ler.
                let tx = render.tx;
                if let Some(span) = after {
                    self.schedule_after(id, Some(tx.clone()), span);
                }
                tokio::spawn(async move {
                    let _ = tx.send(event).await;
                });
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                if let Some(span) = after {
                    self.schedule_after(id, None, span);
                }
            }
        }
        true
    }

    /// Um lote de `after()` terminou (ou estourou o tempo).
    pub fn after_done(&mut self, run: u32) -> Option<AfterRun> {
        let run = self.afters.remove(&run)?;
        self.after_pending = self.after_pending.saturating_sub(1);
        Some(run)
    }
}

/// Envio rápido de um pedaço. 0 = entregue, 1 = buffer cheio (use a versão
/// assíncrona), 2 = renderização encerrada ou cliente desconectado.
#[op2(fast)]
#[smi]
fn op_rr_chunk(state: &mut OpState, #[smi] id: u32, #[buffer] chunk: &[u8]) -> u32 {
    let Some(render) = state.borrow::<Inflight>().renders.get(&id) else {
        return 2;
    };
    match render.tx.try_reserve() {
        Ok(permit) => {
            permit.send(RenderEvent::Chunk(Bytes::copy_from_slice(chunk)));
            0
        }
        Err(mpsc::error::TrySendError::Full(())) => 1,
        Err(mpsc::error::TrySendError::Closed(())) => 2,
    }
}

/// Como `op_rr_chunk`, para HTML em texto (o renderizador do React escreve
/// strings, ADR-0011): o V8 entrega o texto já em UTF-8, sem `Uint8Array` nem
/// codificação em JS.
#[op2(fast)]
#[smi]
fn op_rr_text(state: &mut OpState, #[smi] id: u32, #[string] text: &str) -> u32 {
    let Some(render) = state.borrow::<Inflight>().renders.get(&id) else {
        return 2;
    };
    match render.tx.try_reserve() {
        Ok(permit) => {
            permit.send(RenderEvent::Chunk(Bytes::copy_from_slice(text.as_bytes())));
            0
        }
        Err(mpsc::error::TrySendError::Full(())) => 1,
        Err(mpsc::error::TrySendError::Closed(())) => 2,
    }
}

/// Versão com espera de `op_rr_text` (buffer cheio).
#[op2]
async fn op_rr_text_async(
    state: Rc<RefCell<OpState>>,
    #[smi] id: u32,
    #[string] text: String,
) -> bool {
    let tx = {
        let state = state.borrow();
        match state.borrow::<Inflight>().renders.get(&id) {
            Some(render) => render.tx.clone(),
            None => return false,
        }
    };
    tx.send(RenderEvent::Chunk(Bytes::from(text))).await.is_ok()
}

/// Envio com espera: resolve quando o cliente abriu espaço no buffer.
/// Devolve `false` se o cliente desconectou.
#[op2]
async fn op_rr_chunk_async(
    state: Rc<RefCell<OpState>>,
    #[smi] id: u32,
    #[buffer] chunk: JsBuffer,
) -> bool {
    let tx = {
        let state = state.borrow();
        match state.borrow::<Inflight>().renders.get(&id) {
            Some(render) => render.tx.clone(),
            None => return false,
        }
    };
    tx.send(RenderEvent::Chunk(Bytes::copy_from_slice(&chunk)))
        .await
        .is_ok()
}

/// Headers que o código de servidor pode definir. Cookies passam pela camada
/// de sessão do Rust, nunca por aqui.
const ALLOWED_HEADERS: &[&str] = &[
    "cache-control",
    // Interno: diretiva de ISR para o servidor; nunca vai ao cliente.
    "x-oxact-cache",
    "content-language",
    "link",
    "location",
    "vary",
    "x-robots-tag",
];

/// Define status e headers da resposta. Só vale antes do primeiro pedaço.
#[op2(fast)]
fn op_rr_head(
    state: &mut OpState,
    #[smi] id: u32,
    #[smi] status: u32,
    #[string] headers: &str,
) -> Result<(), deno_error::JsErrorBox> {
    let status = u16::try_from(status)
        .ok()
        .filter(|s| (200..=599).contains(s))
        .ok_or_else(|| deno_error::JsErrorBox::range_error(format!("status inválido: {status}")))?;
    // `nome\nvalor\nnome\nvalor...` (montado pelo bootstrap.js).
    let parts: Vec<&str> = if headers.is_empty() {
        Vec::new()
    } else {
        headers.split('\n').collect()
    };
    if !parts.len().is_multiple_of(2) {
        return Err(deno_error::JsErrorBox::type_error(
            "lista de headers inválida",
        ));
    }
    let mut clean = Vec::with_capacity(parts.len() / 2);
    for &[name, value] in parts.as_chunks::<2>().0 {
        let lower = name.to_ascii_lowercase();
        if !ALLOWED_HEADERS.contains(&lower.as_str()) {
            return Err(deno_error::JsErrorBox::type_error(format!(
                "header não permitido: {name}"
            )));
        }
        if value.bytes().any(|b| b == b'\r' || b == b'\n') {
            return Err(deno_error::JsErrorBox::type_error(
                "valor de header inválido",
            ));
        }
        clean.push((lower, value.to_owned()));
    }
    if let Some(render) = state.borrow::<Inflight>().renders.get(&id) {
        let _ = render.tx.try_send(RenderEvent::Head(crate::ResponseHead {
            status,
            headers: clean,
        }));
    }
    Ok(())
}

/// Headers que nem um route handler define: os do transporte (o servidor
/// HTTP cuida deles) e `set-cookie` (cookies passam pela API controlada).
const DENIED_RESPONSE_HEADERS: &[&str] = &[
    "connection",
    "content-length",
    "keep-alive",
    "proxy-connection",
    "set-cookie",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// Header interno com os cookies de um route handler (JSON). O servidor o
/// tira da resposta e monta cada `Set-Cookie` com as regras de segurança.
pub const COOKIES_HEADER: &str = "x-oxact-cookies";

fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// Status e headers de um route handler. Mais livre que `op_rr_head` (o
/// handler escolhe `content-type`, CORS, `etag`...), com os headers do
/// transporte e os internos negados. Só vale antes do primeiro pedaço.
#[op2(fast)]
fn op_rr_respond(
    state: &mut OpState,
    #[smi] id: u32,
    #[smi] status: u32,
    #[string] headers: &str,
    #[string] cookies: &str,
) -> Result<(), deno_error::JsErrorBox> {
    let status = u16::try_from(status)
        .ok()
        .filter(|s| (200..=599).contains(s))
        .ok_or_else(|| deno_error::JsErrorBox::range_error(format!("status inválido: {status}")))?;
    let parts: Vec<&str> = if headers.is_empty() {
        Vec::new()
    } else {
        headers.split('\n').collect()
    };
    if !parts.len().is_multiple_of(2) {
        return Err(deno_error::JsErrorBox::type_error(
            "lista de headers inválida",
        ));
    }
    let mut clean = Vec::with_capacity(parts.len() / 2 + 1);
    for &[name, value] in parts.as_chunks::<2>().0 {
        let lower = name.to_ascii_lowercase();
        if !is_token(&lower) {
            return Err(deno_error::JsErrorBox::type_error(format!(
                "nome de header inválido: {name}"
            )));
        }
        if DENIED_RESPONSE_HEADERS.contains(&lower.as_str()) || lower.starts_with("x-oxact-") {
            return Err(deno_error::JsErrorBox::type_error(format!(
                "header não permitido: {name}"
            )));
        }
        if value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
            return Err(deno_error::JsErrorBox::type_error(
                "valor de header inválido",
            ));
        }
        clean.push((lower, value.to_owned()));
    }
    if !cookies.is_empty() {
        clean.push((COOKIES_HEADER.to_owned(), cookies.to_owned()));
    }
    if let Some(render) = state.borrow::<Inflight>().renders.get(&id) {
        let _ = render.tx.try_send(RenderEvent::Head(crate::ResponseHead {
            status,
            headers: clean,
        }));
    }
    Ok(())
}

/// Resposta JSON de um invoke.
#[op2(fast)]
fn op_rr_reply(state: &mut OpState, #[smi] id: u32, #[string] json: &str) {
    if let Some(render) = state.borrow::<Inflight>().renders.get(&id) {
        let _ = render.tx.try_send(RenderEvent::Reply(json.to_owned()));
    }
}

/// Hash Argon2id, fora do event loop (é CPU-pesado de propósito).
#[op2]
#[string]
async fn op_rr_password_hash(#[string] password: String) -> Result<String, deno_error::JsErrorBox> {
    tokio::task::spawn_blocking(move || oxact_security::password::hash(&password))
        .await
        .map_err(|e| deno_error::JsErrorBox::generic(e.to_string()))?
        .map_err(deno_error::JsErrorBox::generic)
}

#[op2]
async fn op_rr_password_verify(#[string] password: String, #[string] hash: String) -> bool {
    tokio::task::spawn_blocking(move || oxact_security::password::verify(&password, &hash))
        .await
        .unwrap_or(false)
}

/// `after(fn)` foi chamado na requisição `id`. Se a resposta ainda não
/// terminou, o lote roda quando ela terminar; se já terminou (ex.: `after`
/// dentro de outro `after`), roda logo.
#[op2(fast)]
fn op_rr_after(state: &mut OpState, #[smi] id: u32) {
    let inflight = state.borrow_mut::<Inflight>();
    if let Some(render) = inflight.renders.get_mut(&id) {
        render.after = true;
        return;
    }
    let parent = inflight
        .span_of(id)
        .as_ref()
        .map(oxact_telemetry::parent_of);
    inflight.schedule_after(id, None, parent);
}

/// O lote `run` terminou; `errors` traz as mensagens dos que falharam.
#[op2(fast)]
fn op_rr_after_done(state: &mut OpState, #[smi] run: u32, #[string] errors: &str) {
    let Some(run) = state.borrow_mut::<Inflight>().after_done(run) else {
        return;
    };
    if !errors.is_empty() {
        tracing::error!(error = errors, "after() falhou");
        if let Some(span) = &run.span {
            oxact_telemetry::record_error(span, errors);
        }
    }
}

#[op2(fast)]
fn op_rr_end(state: &mut OpState, #[smi] id: u32, #[string] error: &str) {
    let result = if error.is_empty() {
        Ok(())
    } else {
        Err(RenderError(error.to_owned()))
    };
    state.borrow_mut::<Inflight>().finish(id, result);
}

deno_core::extension!(
    oxact_runtime,
    deps = [deno_webidl, deno_web, deno_fetch, deno_crypto],
    ops = [
        op_rr_chunk,
        op_rr_chunk_async,
        op_rr_text,
        op_rr_text_async,
        op_rr_head,
        op_rr_respond,
        op_rr_reply,
        op_rr_password_hash,
        op_rr_password_verify,
        op_rr_end,
        op_rr_after,
        op_rr_after_done,
        crate::trace::op_rr_trace_enabled,
        crate::trace::op_rr_trace_start,
        crate::trace::op_rr_trace_parent,
        crate::trace::op_rr_trace_end,
        crate::trace::op_rr_trace_render,
        crate::data::op_rr_cache_load,
        crate::data::op_rr_db_run,
        crate::data::op_rr_db_begin,
        crate::data::op_rr_db_finish,
        crate::data::op_rr_db_dialect,
        crate::data::op_rr_cache_get,
        crate::data::op_rr_cache_set,
        crate::data::op_rr_cache_delete,
        crate::data::op_rr_cache_revalidate,
        crate::upload::op_rr_upload_read,
    ],
    esm_entry_point = "ext:oxact_runtime/bootstrap.js",
    esm = [dir "js", "bootstrap.js", "intl_cache.js"],
    options = { load: Arc<AtomicUsize> },
    state = |state, options| {
        state.put(Inflight::new(options.load));
        state.put(crate::trace::OpenSpans::default());
    },
);
