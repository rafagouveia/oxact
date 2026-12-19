// Kysely sobre o banco do oxact. Transações do Kysely funcionam direto
// (o driver mantém a conexão da transação).
//
//   import { Kysely } from "kysely";
//   import { OxactDialect } from "@oxact/server/kysely";
//   export const kysely = new Kysely<Database>({ dialect: new OxactDialect() });

import {
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";
import { db, type RawResult } from "./db";

interface HostDb {
  run(sql: string, params: unknown[], mode: "rows" | "execute", tx: number | null): Promise<RawResult>;
  begin(): Promise<number>;
  finish(tx: number, commit: boolean): Promise<void>;
}

function hostDb(): HostDb {
  return (globalThis as unknown as { __oxact_host: { db: HostDb } }).__oxact_host.db;
}

const RETURNS_ROWS = /^\s*(select|with|pragma|explain|show|values)\b|\breturning\b/i;

class Connection implements DatabaseConnection {
  tx: number | null = null;

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    const mode = RETURNS_ROWS.test(compiled.sql) ? "rows" : "execute";
    const result = await hostDb().run(compiled.sql, [...compiled.parameters], mode, this.tx);
    const rows = result.rows.map(
      (row) => Object.fromEntries(result.columns.map((column, i) => [column, row[i]])) as R,
    );
    return {
      rows,
      numAffectedRows: mode === "execute" ? BigInt(result.rowsAffected) : undefined,
      insertId: result.lastInsertId === null ? undefined : BigInt(result.lastInsertId),
    };
  }

  // biome-ignore lint/correctness/useYield: streaming não suportado
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("streamQuery não é suportado pelo oxact");
  }
}

class OxactDriver implements Driver {
  async init() {}
  async acquireConnection() {
    return new Connection();
  }
  async beginTransaction(connection: DatabaseConnection) {
    (connection as Connection).tx = await hostDb().begin();
  }
  async commitTransaction(connection: DatabaseConnection) {
    await finish(connection as Connection, true);
  }
  async rollbackTransaction(connection: DatabaseConnection) {
    await finish(connection as Connection, false);
  }
  async releaseConnection() {}
  async destroy() {}
}

async function finish(connection: Connection, commit: boolean) {
  if (connection.tx === null) return;
  const tx = connection.tx;
  connection.tx = null;
  await hostDb().finish(tx, commit);
}

export interface OxactDialectOptions {
  /**
   * Banco do app. Informe ao criar o Kysely no nível do módulo: o snapshot do
   * build avalia o módulo sem banco conectado. Sem isso, vem de DATABASE_URL.
   */
  dialect?: "postgresql" | "sqlite" | "mysql";
}

/** Dialeto do Kysely para Postgres, SQLite ou MySQL. */
export class OxactDialect implements Dialect {
  readonly #dialect: OxactDialectOptions["dialect"];

  constructor(options: OxactDialectOptions = {}) {
    this.#dialect = options.dialect;
  }

  #resolve() {
    return this.#dialect ?? db.dialect();
  }

  createDriver() {
    return new OxactDriver();
  }
  createAdapter() {
    const dialect = this.#resolve();
    if (dialect === "postgresql") return new PostgresAdapter();
    if (dialect === "mysql") return new MysqlAdapter();
    return new SqliteAdapter();
  }
  createQueryCompiler() {
    const dialect = this.#resolve();
    if (dialect === "postgresql") return new PostgresQueryCompiler();
    if (dialect === "mysql") return new MysqlQueryCompiler();
    return new SqliteQueryCompiler();
  }
  // biome-ignore lint/suspicious/noExplicitAny: assinatura do Kysely
  createIntrospector(kysely: Kysely<any>) {
    const dialect = this.#resolve();
    if (dialect === "postgresql") return new PostgresIntrospector(kysely);
    if (dialect === "mysql") return new MysqlIntrospector(kysely);
    return new SqliteIntrospector(kysely);
  }
}
