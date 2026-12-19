use serde_json::Value;
use sqlx::postgres::{PgArguments, PgColumn, PgRow, PgTypeInfo};
use sqlx::{Arguments, Column, Executor, PgConnection, Row, Statement, TypeInfo, ValueRef};

use crate::{DbError, Mode, QueryOutput, base64, param_error, sql_str};

pub(crate) async fn run(
    conn: &mut PgConnection,
    sql: &str,
    params: &[Value],
    mode: Mode,
) -> Result<QueryOutput, DbError> {
    // O servidor infere o tipo de cada parâmetro; o statement fica em cache na
    // conexão, então a segunda execução não paga o prepare de novo.
    let statement = conn.prepare(sql_str(sql)).await?;
    let types: Vec<PgTypeInfo> = match statement.parameters() {
        Some(either::Either::Left(types)) => types.to_vec(),
        _ => Vec::new(),
    };
    if types.len() != params.len() {
        return Err(param_error(
            params.len(),
            format!(
                "a query espera {} parâmetros, recebeu {}",
                types.len(),
                params.len()
            ),
        ));
    }
    let mut args = PgArguments::default();
    for (index, (value, ty)) in params.iter().zip(&types).enumerate() {
        bind(&mut args, index, value, ty)?;
    }
    let columns: Vec<String> = statement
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
                ..QueryOutput::default()
            })
        }
        Mode::Rows => {
            let rows = query.fetch_all(&mut *conn).await?;
            let rows = rows.iter().map(decode_row).collect::<Result<Vec<_>, _>>()?;
            Ok(QueryOutput {
                columns,
                rows_affected: rows.len() as u64,
                rows,
                last_insert_id: None,
            })
        }
    }
}

fn bind(
    args: &mut PgArguments,
    index: usize,
    value: &Value,
    ty: &PgTypeInfo,
) -> Result<(), DbError> {
    let name = ty.name();
    let err = |message: String| param_error(index, message);
    let check =
        |r: Result<(), sqlx::error::BoxDynError>| r.map_err(|e| param_error(index, e.to_string()));

    macro_rules! typed {
        ($t:ty, $convert:expr) => {{
            let converted: Option<$t> = if value.is_null() {
                None
            } else {
                Some($convert.ok_or_else(|| err(format!("esperava {name}, veio {value}")))?)
            };
            check(args.add(converted))
        }};
    }

    match name {
        "BOOL" => typed!(bool, value.as_bool()),
        "INT2" => typed!(i16, as_i64(value).and_then(|n| i16::try_from(n).ok())),
        "INT4" => typed!(i32, as_i64(value).and_then(|n| i32::try_from(n).ok())),
        "INT8" => typed!(i64, as_i64(value)),
        "FLOAT4" => typed!(f32, as_f64(value).map(|f| f as f32)),
        "FLOAT8" => typed!(f64, as_f64(value)),
        "NUMERIC" => typed!(
            rust_decimal::Decimal,
            number_text(value).and_then(|s| s.parse().ok())
        ),
        "UUID" => typed!(uuid::Uuid, value.as_str().and_then(|s| s.parse().ok())),
        "JSON" | "JSONB" => {
            // JSON é um valor: null vira JSON null, não SQL NULL.
            check(args.add(sqlx::types::Json(value.clone())))
        }
        "TIMESTAMPTZ" => typed!(
            chrono::DateTime<chrono::Utc>,
            value
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|d| d.with_timezone(&chrono::Utc))
        ),
        "TIMESTAMP" => typed!(
            chrono::NaiveDateTime,
            value.as_str().and_then(|s| {
                s.parse::<chrono::NaiveDateTime>().ok().or_else(|| {
                    chrono::DateTime::parse_from_rfc3339(s)
                        .ok()
                        .map(|d| d.naive_utc())
                })
            })
        ),
        "DATE" => typed!(
            chrono::NaiveDate,
            value.as_str().and_then(|s| s.get(..10)?.parse().ok())
        ),
        "TIME" => typed!(
            chrono::NaiveTime,
            value.as_str().and_then(|s| s.parse().ok())
        ),
        "BYTEA" => typed!(Vec<u8>, value.as_str().and_then(decode_base64)),
        "TEXT[]" | "VARCHAR[]" => typed!(Vec<String>, string_list(value)),
        "INT4[]" => typed!(
            Vec<i32>,
            value.as_array().and_then(|a| a
                .iter()
                .map(|v| as_i64(v).and_then(|n| i32::try_from(n).ok()))
                .collect())
        ),
        "INT8[]" => typed!(
            Vec<i64>,
            value
                .as_array()
                .and_then(|a| a.iter().map(as_i64).collect())
        ),
        "UUID[]" => typed!(
            Vec<uuid::Uuid>,
            value
                .as_array()
                .and_then(|a| a.iter().map(|v| v.as_str()?.parse().ok()).collect())
        ),
        // Texto e tipos sem conversão dedicada (enums, citext…): string.
        _ => typed!(
            String,
            match value {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Bool(b) => Some(b.to_string()),
                other => Some(other.to_string()),
            }
        ),
    }
}

fn as_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)),
        Value::String(s) => s.parse().ok(),
        Value::Bool(b) => Some(i64::from(*b)),
        _ => None,
    }
}

fn as_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn number_text(value: &Value) -> Option<String> {
    match value {
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) => Some(s.clone()),
        _ => None,
    }
}

fn string_list(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(str::to_owned))
        .collect()
}

fn decode_base64(text: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(text).ok()
}

fn decode_row(row: &PgRow) -> Result<Vec<Value>, DbError> {
    row.columns()
        .iter()
        .map(|column| decode(row, column))
        .collect()
}

fn decode(row: &PgRow, column: &PgColumn) -> Result<Value, DbError> {
    let i = column.ordinal();
    if row.try_get_raw(i)?.is_null() {
        return Ok(Value::Null);
    }
    let name = column.type_info().name();
    Ok(match name {
        "BOOL" => Value::Bool(row.try_get(i)?),
        "INT2" => Value::from(row.try_get::<i16, _>(i)?),
        "INT4" => Value::from(row.try_get::<i32, _>(i)?),
        "OID" => Value::from(row.try_get::<sqlx::postgres::types::Oid, _>(i)?.0),
        // int8 passa de 2^53: devolve número só quando cabe sem perder precisão.
        "INT8" => {
            let n: i64 = row.try_get(i)?;
            if n.unsigned_abs() <= (1u64 << 53) {
                Value::from(n)
            } else {
                Value::String(n.to_string())
            }
        }
        "FLOAT4" => Value::from(row.try_get::<f32, _>(i)?),
        "FLOAT8" => Value::from(row.try_get::<f64, _>(i)?),
        "NUMERIC" => Value::String(row.try_get::<rust_decimal::Decimal, _>(i)?.to_string()),
        "TEXT" | "VARCHAR" | "BPCHAR" | "NAME" | "CHAR" | "CITEXT" => {
            Value::String(row.try_get(i)?)
        }
        "UUID" => Value::String(row.try_get::<uuid::Uuid, _>(i)?.to_string()),
        "JSON" | "JSONB" => row.try_get::<sqlx::types::Json<Value>, _>(i)?.0,
        "TIMESTAMPTZ" => Value::String(
            row.try_get::<chrono::DateTime<chrono::Utc>, _>(i)?
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        ),
        "TIMESTAMP" => Value::String(
            row.try_get::<chrono::NaiveDateTime, _>(i)?
                .format("%Y-%m-%dT%H:%M:%S%.3f")
                .to_string(),
        ),
        "DATE" => Value::String(row.try_get::<chrono::NaiveDate, _>(i)?.to_string()),
        "TIME" => Value::String(row.try_get::<chrono::NaiveTime, _>(i)?.to_string()),
        "BYTEA" => base64(&row.try_get::<Vec<u8>, _>(i)?),
        "TEXT[]" | "VARCHAR[]" => Value::from(row.try_get::<Vec<String>, _>(i)?),
        "INT4[]" => Value::from(row.try_get::<Vec<i32>, _>(i)?),
        "INT8[]" => Value::from(row.try_get::<Vec<i64>, _>(i)?),
        "BOOL[]" => Value::from(row.try_get::<Vec<bool>, _>(i)?),
        "UUID[]" => Value::from(
            row.try_get::<Vec<uuid::Uuid>, _>(i)?
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>(),
        ),
        _ => {
            // Enums e domínios chegam como texto.
            if let Ok(text) = row.try_get_unchecked::<String, _>(i) {
                Value::String(text)
            } else {
                return Err(DbError::UnsupportedColumn {
                    column: column.name().to_owned(),
                    type_name: name.to_owned(),
                });
            }
        }
    })
}
