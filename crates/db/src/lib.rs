//! Banco de dados do código de servidor (ADR-0007).
//!
//! Conexão, pool e TLS ficam em Rust; o JS recebe só os resultados. Os ORMs
//! (Drizzle, Kysely) usam isto pelos adaptadores do `@oxact/server/db`.
//!
//! Valores entram e saem como JSON:
//! - Postgres: a query é preparada primeiro e cada parâmetro é convertido para
//!   o tipo que o servidor inferiu (como faz o `node-postgres`), então uma
//!   string vira `uuid`, `timestamptz`, `numeric`… conforme a coluna.
//! - SQLite e MySQL: o tipo vem do próprio valor JSON.
//! - Resultados: decodificados pelo tipo da coluna (datas em ISO 8601, `bytea`
//!   e BLOB em base64, `numeric` em string para não perder precisão).

mod mysql;
mod postgres;
mod sqlite;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tokio::sync::Mutex;

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("{0}")]
    Sql(#[from] sqlx::Error),
    #[error("URL de banco não suportada (use postgres://, sqlite: ou mysql://)")]
    UnsupportedUrl,
    #[error("parâmetro {index}: {message}")]
    Param { index: usize, message: String },
    #[error("coluna {column}: tipo {type_name} não suportado")]
    UnsupportedColumn { column: String, type_name: String },
    #[error("transação {0} desconhecida ou em uso")]
    UnknownTransaction(u64),
}

/// `Rows` para SELECT/RETURNING; `Execute` para comandos (linhas afetadas).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Rows,
    Execute,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryOutput {
    pub columns: Vec<String>,
    /// Linhas como listas, na ordem de `columns`.
    pub rows: Vec<Vec<Value>>,
    pub rows_affected: u64,
    pub last_insert_id: Option<i64>,
}

enum Backend {
    Postgres(sqlx::PgPool),
    Sqlite(sqlx::SqlitePool),
    MySql(sqlx::MySqlPool),
}

enum Tx {
    Postgres(sqlx::Transaction<'static, sqlx::Postgres>),
    Sqlite(sqlx::Transaction<'static, sqlx::Sqlite>),
    MySql(sqlx::Transaction<'static, sqlx::MySql>),
}

/// Transações esquecidas abertas são desfeitas depois disso.
const TX_MAX_AGE: Duration = Duration::from_secs(60);

pub struct Database {
    backend: Backend,
    txs: Mutex<HashMap<u64, (Tx, Instant)>>,
    next_tx: AtomicU64,
}

impl Database {
    pub async fn connect(url: &str, max_connections: u32) -> Result<Self, DbError> {
        let backend = if url.starts_with("postgres://") || url.starts_with("postgresql://") {
            Backend::Postgres(
                sqlx::postgres::PgPoolOptions::new()
                    .max_connections(max_connections)
                    .connect(url)
                    .await?,
            )
        } else if url.starts_with("sqlite:") {
            let options: sqlx::sqlite::SqliteConnectOptions = url.parse()?;
            Backend::Sqlite(
                sqlx::sqlite::SqlitePoolOptions::new()
                    .max_connections(max_connections)
                    .connect_with(
                        options
                            .create_if_missing(true)
                            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
                            .foreign_keys(true),
                    )
                    .await?,
            )
        } else if url.starts_with("mysql://") || url.starts_with("mariadb://") {
            Backend::MySql(
                sqlx::mysql::MySqlPoolOptions::new()
                    .max_connections(max_connections)
                    .connect(url)
                    .await?,
            )
        } else {
            return Err(DbError::UnsupportedUrl);
        };
        Ok(Self {
            backend,
            txs: Mutex::new(HashMap::new()),
            next_tx: AtomicU64::new(1),
        })
    }

    /// `postgresql`, `sqlite` ou `mysql` (nomes usados pelos ORMs).
    pub fn dialect(&self) -> &'static str {
        match self.backend {
            Backend::Postgres(_) => "postgresql",
            Backend::Sqlite(_) => "sqlite",
            Backend::MySql(_) => "mysql",
        }
    }

    pub async fn run(
        &self,
        sql: &str,
        params: &[Value],
        mode: Mode,
        tx: Option<u64>,
    ) -> Result<QueryOutput, DbError> {
        if let Some(id) = tx {
            // Retira a transação do mapa enquanto usa: chamadas concorrentes
            // na mesma transação recebem erro em vez de se misturarem.
            let (mut tx, started) = self
                .txs
                .lock()
                .await
                .remove(&id)
                .ok_or(DbError::UnknownTransaction(id))?;
            let result = match &mut tx {
                Tx::Postgres(t) => postgres::run(t, sql, params, mode).await,
                Tx::Sqlite(t) => sqlite::run(t, sql, params, mode).await,
                Tx::MySql(t) => mysql::run(t, sql, params, mode).await,
            };
            self.txs.lock().await.insert(id, (tx, started));
            return result;
        }
        match &self.backend {
            Backend::Postgres(pool) => {
                postgres::run(&mut *pool.acquire().await?, sql, params, mode).await
            }
            Backend::Sqlite(pool) => {
                sqlite::run(&mut *pool.acquire().await?, sql, params, mode).await
            }
            Backend::MySql(pool) => {
                mysql::run(&mut *pool.acquire().await?, sql, params, mode).await
            }
        }
    }

    pub async fn begin(&self) -> Result<u64, DbError> {
        self.expire_old_transactions().await;
        let tx = match &self.backend {
            Backend::Postgres(pool) => Tx::Postgres(pool.begin().await?),
            Backend::Sqlite(pool) => Tx::Sqlite(pool.begin().await?),
            Backend::MySql(pool) => Tx::MySql(pool.begin().await?),
        };
        let id = self.next_tx.fetch_add(1, Ordering::Relaxed);
        self.txs.lock().await.insert(id, (tx, Instant::now()));
        Ok(id)
    }

    pub async fn finish(&self, id: u64, commit: bool) -> Result<(), DbError> {
        let (tx, _) = self
            .txs
            .lock()
            .await
            .remove(&id)
            .ok_or(DbError::UnknownTransaction(id))?;
        match (tx, commit) {
            (Tx::Postgres(t), true) => t.commit().await?,
            (Tx::Postgres(t), false) => t.rollback().await?,
            (Tx::Sqlite(t), true) => t.commit().await?,
            (Tx::Sqlite(t), false) => t.rollback().await?,
            (Tx::MySql(t), true) => t.commit().await?,
            (Tx::MySql(t), false) => t.rollback().await?,
        }
        Ok(())
    }

    async fn expire_old_transactions(&self) {
        let mut txs = self.txs.lock().await;
        // Descartar a transação faz rollback.
        txs.retain(|_, (_, started)| started.elapsed() < TX_MAX_AGE);
    }
}

pub(crate) fn param_error(index: usize, message: impl Into<String>) -> DbError {
    DbError::Param {
        index: index + 1,
        message: message.into(),
    }
}

/// O SQL vem do código de servidor da aplicação (confiável); valores do
/// usuário sempre entram como parâmetros, nunca concatenados.
pub(crate) fn sql_str(sql: &str) -> sqlx::SqlStr {
    sqlx::SqlSafeStr::into_sql_str(sqlx::AssertSqlSafe(sql.to_owned()))
}

pub(crate) fn base64(bytes: &[u8]) -> Value {
    use base64::Engine;
    Value::String(base64::engine::general_purpose::STANDARD.encode(bytes))
}
