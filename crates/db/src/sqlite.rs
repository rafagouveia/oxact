use serde_json::Value;
use sqlx::sqlite::{SqliteArguments, SqliteRow};
use sqlx::{Arguments, Column, Executor, Row, SqliteConnection, Statement, TypeInfo, ValueRef};

use crate::{DbError, Mode, QueryOutput, base64, param_error, sql_str};

pub(crate) async fn run(
    conn: &mut SqliteConnection,
    sql: &str,
    params: &[Value],
    mode: Mode,
) -> Result<QueryOutput, DbError> {
    let mut args = SqliteArguments::default();
    for (index, value) in params.iter().enumerate() {
        let result = match value {
            Value::Null => args.add(None::<String>),
            Value::Bool(b) => args.add(i64::from(*b)),
            Value::Number(n) => match n.as_i64() {
                Some(i) => args.add(i),
                None => args.add(n.as_f64().unwrap_or(f64::NAN)),
            },
            Value::String(s) => args.add(s.clone()),
            // Listas e objetos vão como JSON (use json_extract no SQL).
            other => args.add(other.to_string()),
        };
        result.map_err(|e| param_error(index, e.to_string()))?;
    }

    let columns: Vec<String> = conn
        .prepare(sql_str(sql))
        .await?
        .columns()
        .iter()
        .map(|c| c.name().to_owned())
        .collect();
    let query = sqlx::query_with(sqlx::AssertSqlSafe(sql.to_owned()), args);
    match mode {
        Mode::Execute => {
            let result = query.execute(&mut *conn).await?;
            Ok(QueryOutput {
                columns,
                rows_affected: result.rows_affected(),
                last_insert_id: Some(result.last_insert_rowid()),
                rows: Vec::new(),
            })
        }
        Mode::Rows => {
            let rows = query.fetch_all(&mut *conn).await?;
            let rows: Vec<Vec<Value>> = rows.iter().map(decode_row).collect::<Result<_, _>>()?;
            Ok(QueryOutput {
                columns,
                rows_affected: rows.len() as u64,
                rows,
                last_insert_id: None,
            })
        }
    }
}

fn decode_row(row: &SqliteRow) -> Result<Vec<Value>, DbError> {
    (0..row.len())
        .map(|i| {
            let raw = row.try_get_raw(i)?;
            if raw.is_null() {
                return Ok(Value::Null);
            }
            // SQLite é dinâmico: o tipo é o do valor guardado, não da coluna.
            let kind = raw.type_info().name().to_owned();
            Ok(match kind.as_str() {
                "INTEGER" => Value::from(row.try_get::<i64, _>(i)?),
                "REAL" => Value::from(row.try_get::<f64, _>(i)?),
                "BLOB" => base64(&row.try_get::<Vec<u8>, _>(i)?),
                _ => Value::String(row.try_get::<String, _>(i)?),
            })
        })
        .collect()
}
