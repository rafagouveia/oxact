//! Ops de banco (ADR-0007). O pool vive no runtime principal do tokio: as
//! conexões do sqlx ficam presas ao runtime em que nasceram, então cada op
//! despacha a consulta para lá e só espera o resultado aqui.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use deno_core::{OpState, op2};
use deno_error::JsErrorBox;
use oxact_db::{Database, Mode};
use serde_json::Value;

pub(crate) struct DbState {
    pub db: Option<Arc<Database>>,
    pub io: Option<tokio::runtime::Handle>,
}

fn handles(
    state: &Rc<RefCell<OpState>>,
) -> Result<(Arc<Database>, tokio::runtime::Handle), JsErrorBox> {
    let state = state.borrow();
    let db_state = state.borrow::<DbState>();
    match (&db_state.db, &db_state.io) {
        (Some(db), Some(io)) => Ok((Arc::clone(db), io.clone())),
        _ => Err(JsErrorBox::generic(
            "banco não configurado: defina DATABASE_URL (postgres://, sqlite: ou mysql://)",
        )),
    }
}

async fn on_io<T: Send + 'static>(
    io: tokio::runtime::Handle,
    work: impl Future<Output = Result<T, oxact_db::DbError>> + Send + 'static,
) -> Result<T, JsErrorBox> {
    io.spawn(work)
        .await
        .map_err(|e| JsErrorBox::generic(e.to_string()))?
        .map_err(|e| JsErrorBox::generic(e.to_string()))
}

/// Parâmetros e resultado cruzam como texto JSON, não como `serde_json::Value`
/// convertido pelo serde_v8: se alguma dependência ligar o `arbitrary_precision`
/// do serde_json (o Rolldown liga), números virariam objetos no JS.
#[op2]
#[string]
pub(crate) async fn op_rr_db_run(
    state: Rc<RefCell<OpState>>,
    #[string] sql: String,
    #[string] params: String,
    #[string] mode: String,
    #[serde] tx: Option<u64>,
) -> Result<String, JsErrorBox> {
    let params: Vec<Value> = serde_json::from_str(&params)
        .map_err(|e| JsErrorBox::type_error(format!("parâmetros inválidos: {e}")))?;
    let (db, io) = handles(&state)?;
    let mode = if mode == "execute" {
        Mode::Execute
    } else {
        Mode::Rows
    };
    let output = on_io(io, async move { db.run(&sql, &params, mode, tx).await }).await?;
    serde_json::to_string(&output).map_err(|e| JsErrorBox::generic(e.to_string()))
}

#[op2]
#[serde]
pub(crate) async fn op_rr_db_begin(state: Rc<RefCell<OpState>>) -> Result<u64, JsErrorBox> {
    let (db, io) = handles(&state)?;
    on_io(io, async move { db.begin().await }).await
}

#[op2]
pub(crate) async fn op_rr_db_finish(
    state: Rc<RefCell<OpState>>,
    #[serde] tx: u64,
    commit: bool,
) -> Result<(), JsErrorBox> {
    let (db, io) = handles(&state)?;
    on_io(io, async move { db.finish(tx, commit).await }).await
}

#[op2]
#[string]
pub(crate) fn op_rr_db_dialect(state: &mut OpState) -> String {
    state
        .try_borrow::<DbState>()
        .and_then(|s| s.db.as_ref())
        .map(|db| db.dialect().to_owned())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Cache compartilhado
// ---------------------------------------------------------------------------

fn shared_cache(state: &OpState) -> Arc<crate::cache::Cache> {
    Arc::clone(state.borrow::<Arc<crate::cache::Cache>>())
}

#[op2]
#[string]
pub(crate) fn op_rr_cache_get(state: &mut OpState, #[string] key: &str) -> Option<String> {
    shared_cache(state)
        .get_data(key)
        .map(|json| json.to_string())
}

/// Como `op_rr_cache_get`, consultando o L2 (Redis, disco) se faltar na
/// memória. Usada pelo `cache.wrap`.
#[op2]
#[string]
pub(crate) async fn op_rr_cache_load(
    state: Rc<RefCell<OpState>>,
    #[string] key: String,
) -> Option<String> {
    let cache = shared_cache(&state.borrow());
    if !cache.tiered_reads() {
        return cache.get_data(&key).map(|json| json.to_string());
    }
    cache.load_data(&key).await.map(|json| json.to_string())
}

#[op2]
pub(crate) fn op_rr_cache_set(
    state: &mut OpState,
    #[string] key: &str,
    #[string] json: &str,
    ttl_secs: f64,
    #[serde] tags: Vec<String>,
) {
    let ttl = std::time::Duration::from_secs_f64(ttl_secs.clamp(0.0, 31_536_000.0));
    shared_cache(state).set_data(key, json, ttl, &tags);
}

#[op2(fast)]
pub(crate) fn op_rr_cache_delete(state: &mut OpState, #[string] key: &str) {
    shared_cache(state).delete_data(key);
}

#[op2]
pub(crate) fn op_rr_cache_revalidate(
    state: &mut OpState,
    #[serde] tags: Vec<String>,
    #[serde] paths: Vec<String>,
) {
    shared_cache(state).revalidate(&tags, &paths);
}
