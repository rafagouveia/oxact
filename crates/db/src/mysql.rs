use serde_json::Value;
use sqlx::mysql::{MySqlArguments, MySqlRow};
use sqlx::{Arguments, Column, Executor, MySqlConnection, Row, Statement, TypeInfo, ValueRef};

use crate::{DbError, Mode, QueryOutput, base64, param_error, sql_str};

pub(crate) async fn run(
    conn: &mut MySqlConnection,
    sql: &str,
    params: &[Value],
    mode: Mode,
) -> Result<QueryOutput, DbError> {
    let mut args = MySqlArguments::default();
    for (index, value) in params.iter().enumerate() {
        // O MySQL converte o tipo do parâmetro para o da coluna.
        let result = match value {
            Value::Null => args.add(None::<String>),
            Value::Bool(b) => args.add(*b),
            Value::Number(n) => match n.as_i64() {
                Some(i) => args.add(i),
                None => args.add(n.as_f64().unwrap_or(f64::NAN)),
            },
            Value::String(s) => args.add(s.clone()),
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
                last_insert_id: i64::try_from(result.last_insert_id()).ok(),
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

fn decode_row(row: &MySqlRow) -> Result<Vec<Value>, DbError> {
    row.columns()
        .iter()
        .map(|column| {
            let i = column.ordinal();
            if row.try_get_raw(i)?.is_null() {
                return Ok(Value::Null);
            }
            let name = column.type_info().name();
            Ok(match name {
                "BOOLEAN" => Value::Bool(row.try_get(i)?),
                "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => {
                    Value::from(row.try_get::<i64, _>(i)?)
                }
                "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED"
                | "INT UNSIGNED" | "BIGINT UNSIGNED" => Value::from(row.try_get::<u64, _>(i)?),
                "FLOAT" => Value::from(row.try_get::<f32, _>(i)?),
                "DOUBLE" => Value::from(row.try_get::<f64, _>(i)?),
                "DECIMAL" => Value::String(row.try_get::<rust_decimal::Decimal, _>(i)?.to_string()),
                "JSON" => row.try_get::<sqlx::types::Json<Value>, _>(i)?.0,
                "DATETIME" => Value::String(
                    row.try_get::<chrono::NaiveDateTime, _>(i)?
                        .format("%Y-%m-%dT%H:%M:%S%.3f")
                        .to_string(),
                ),
                "TIMESTAMP" => Value::String(
                    row.try_get::<chrono::DateTime<chrono::Utc>, _>(i)?
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                ),
                "DATE" => Value::String(row.try_get::<chrono::NaiveDate, _>(i)?.to_string()),
                "TIME" => Value::String(row.try_get::<chrono::NaiveTime, _>(i)?.to_string()),
                "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BINARY" | "VARBINARY" => {
                    base64(&row.try_get::<Vec<u8>, _>(i)?)
                }
                _ => Value::String(row.try_get_unchecked::<String, _>(i)?),
            })
        })
        .collect()
}
