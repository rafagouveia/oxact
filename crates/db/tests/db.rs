//! SQLite roda sempre. Postgres e MySQL rodam quando há um servidor:
//! `OXACT_TEST_POSTGRES=postgres://...` / `OXACT_TEST_MYSQL=mysql://...`.

use oxact_db::{Database, Mode};
use serde_json::{Value, json};

async fn rows(db: &Database, sql: &str, params: &[Value]) -> Vec<Vec<Value>> {
    db.run(sql, params, Mode::Rows, None).await.unwrap().rows
}

#[tokio::test]
async fn sqlite_types_params_and_transactions() {
    let db = Database::connect("sqlite::memory:", 1).await.unwrap();
    assert_eq!(db.dialect(), "sqlite");
    db.run(
        "create table t (id integer primary key, nome text, nota real, dados blob, extra text)",
        &[],
        Mode::Execute,
        None,
    )
    .await
    .unwrap();

    let out = db
        .run(
            "insert into t (nome, nota, extra) values (?, ?, ?)",
            &[json!("ana"), json!(9.5), json!({ "a": 1 })],
            Mode::Execute,
            None,
        )
        .await
        .unwrap();
    assert_eq!((out.rows_affected, out.last_insert_id), (1, Some(1)));

    let out = db
        .run(
            "select id, nome, nota, dados, extra from t",
            &[],
            Mode::Rows,
            None,
        )
        .await
        .unwrap();
    assert_eq!(out.columns, ["id", "nome", "nota", "dados", "extra"]);
    assert_eq!(
        out.rows,
        vec![vec![
            json!(1),
            json!("ana"),
            json!(9.5),
            Value::Null,
            json!(r#"{"a":1}"#)
        ]]
    );

    // Transação: rollback desfaz, commit grava.
    let tx = db.begin().await.unwrap();
    db.run(
        "insert into t (nome) values (?)",
        &[json!("bia")],
        Mode::Execute,
        Some(tx),
    )
    .await
    .unwrap();
    db.finish(tx, false).await.unwrap();
    assert_eq!(
        rows(&db, "select count(*) from t", &[]).await,
        vec![vec![json!(1)]]
    );
    let tx = db.begin().await.unwrap();
    db.run(
        "insert into t (nome) values (?)",
        &[json!("bia")],
        Mode::Execute,
        Some(tx),
    )
    .await
    .unwrap();
    db.finish(tx, true).await.unwrap();
    assert_eq!(
        rows(&db, "select count(*) from t", &[]).await,
        vec![vec![json!(2)]]
    );
    assert!(db.finish(tx, true).await.is_err(), "transação já encerrada");

    // Injeção: o valor é parâmetro, nunca SQL.
    let evil = json!("x'); drop table t; --");
    db.run(
        "insert into t (nome) values (?)",
        std::slice::from_ref(&evil),
        Mode::Execute,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        rows(
            &db,
            "select nome from t where nome = ?",
            std::slice::from_ref(&evil)
        )
        .await,
        vec![vec![evil]]
    );
}

#[tokio::test]
async fn postgres_infers_parameter_types() {
    let Ok(url) = std::env::var("OXACT_TEST_POSTGRES") else {
        eprintln!("OXACT_TEST_POSTGRES ausente: pulando");
        return;
    };
    let db = Database::connect(&url, 2).await.unwrap();
    assert_eq!(db.dialect(), "postgresql");
    db.run("drop table if exists rr_tipos", &[], Mode::Execute, None)
        .await
        .unwrap();
    db.run(
        "create table rr_tipos (
            id uuid primary key, n int4, grande int8, preco numeric(12,2), ativo bool,
            criado timestamptz, dia date, dados jsonb, tags text[], bin bytea, nome text)",
        &[],
        Mode::Execute,
        None,
    )
    .await
    .unwrap();

    // Tudo chega como string/número JSON; o Postgres inferiu os tipos.
    let out = db
        .run(
            "insert into rr_tipos values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
            &[
                json!("2f1c9c62-0a9e-4a8e-9b8e-6f6c2a1d0b11"),
                json!(42),
                json!("9007199254740993"),
                json!("1234.50"),
                json!(true),
                json!("2026-11-19T10:00:00.000Z"),
                json!("2026-11-19"),
                json!({ "a": [1, 2] }),
                json!(["x", "y"]),
                json!("AQID"),
                Value::Null,
            ],
            Mode::Execute,
            None,
        )
        .await
        .unwrap();
    assert_eq!(out.rows_affected, 1);

    let out = db
        .run(
            "select * from rr_tipos where id = $1",
            &[json!("2f1c9c62-0a9e-4a8e-9b8e-6f6c2a1d0b11")],
            Mode::Rows,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        out.rows,
        vec![vec![
            json!("2f1c9c62-0a9e-4a8e-9b8e-6f6c2a1d0b11"),
            json!(42),
            json!("9007199254740993"), // > 2^53: string para não perder precisão
            json!("1234.50"),
            json!(true),
            json!("2026-11-19T10:00:00.000Z"),
            json!("2026-11-19"),
            json!({ "a": [1, 2] }),
            json!(["x", "y"]),
            json!("AQID"),
            Value::Null,
        ]]
    );

    let tx = db.begin().await.unwrap();
    db.run(
        "update rr_tipos set n = $1",
        &[json!(7)],
        Mode::Execute,
        Some(tx),
    )
    .await
    .unwrap();
    db.finish(tx, false).await.unwrap();
    assert_eq!(
        rows(&db, "select n from rr_tipos", &[]).await,
        vec![vec![json!(42)]]
    );

    let err = db
        .run(
            "select $1::int4",
            &[json!("não é número")],
            Mode::Rows,
            None,
        )
        .await
        .unwrap_err();
    assert!(err.to_string().contains("parâmetro 1"), "{err}");
    db.run("drop table rr_tipos", &[], Mode::Execute, None)
        .await
        .unwrap();
}
