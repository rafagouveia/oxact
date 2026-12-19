// Banco de dados do código de servidor (ADR-0007). Pool, TLS e credenciais
// ficam em Rust; aqui só passam SQL, parâmetros e resultados.
//
//   const tarefas = await db.sql`select * from tarefas where autor = ${user}`;
//   await db.transaction(async () => { ...; ... });  // tudo na mesma conexão

export type Dialect = "postgresql" | "sqlite" | "mysql";
export type Row = Record<string, unknown>;

export interface RawResult {
  columns: string[];
  rows: unknown[][];
  rowsAffected: number;
  lastInsertId: number | null;
}

interface HostDb {
  run(sql: string, params: unknown[], mode: "rows" | "execute", tx: number | null): Promise<RawResult>;
  begin(): Promise<number>;
  finish(tx: number, commit: boolean): Promise<void>;
  dialect(): string;
}

interface AsyncVariable<T> {
  enter(value: T): unknown;
  get(): T | undefined;
}

interface Host {
  db: HostDb;
  asyncContext: {
    Variable: new <T>() => AsyncVariable<T>;
    restore(previous: unknown): void;
  };
}

function host(): Host {
  const value = (globalThis as unknown as { __oxact_host?: Host }).__oxact_host;
  if (!value) throw new Error("@oxact/server/db só funciona no servidor");
  return value;
}

// Transação atual do fluxo assíncrono: segue os awaits, então requisições
// concorrentes nunca se misturam.
let currentTx: AsyncVariable<number> | undefined;
function txVariable(): AsyncVariable<number> {
  currentTx ??= new (host().asyncContext.Variable)<number>();
  return currentTx;
}

function withValue<T>(variable: AsyncVariable<number>, value: number, fn: () => T): T {
  const previous = variable.enter(value);
  try {
    return fn();
  } finally {
    host().asyncContext.restore(previous);
  }
}

/** Parâmetros: só valores JSON (Date vira ISO 8601). */
function normalize(params: readonly unknown[] = []): unknown[] {
  return params.map((value) => {
    if (value instanceof Date) return value.toISOString();
    if (value === undefined) return null;
    if (typeof value === "bigint") return value.toString();
    if (value instanceof Uint8Array) return btoa(String.fromCharCode(...value));
    return value;
  });
}

/** Executa no Rust, dentro da transação atual, se houver. */
export function raw(sql: string, params: readonly unknown[] = [], mode: "rows" | "execute" = "rows"): Promise<RawResult> {
  return host().db.run(sql, normalize(params), mode, txVariable().get() ?? null);
}

function toObjects<T>({ columns, rows }: RawResult): T[] {
  return rows.map((row) => {
    const object: Row = {};
    columns.forEach((column, i) => {
      object[column] = row[i];
    });
    return object as T;
  });
}

function placeholder(dialect: string, index: number): string {
  return dialect === "postgresql" ? `$${index}` : "?";
}

export const db = {
  dialect(): Dialect {
    const dialect = host().db.dialect();
    if (!dialect) throw new Error("banco não configurado: defina DATABASE_URL");
    return dialect as Dialect;
  },

  /** Linhas como objetos. */
  async query<T = Row>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return toObjects<T>(await raw(sql, params, "rows"));
  },

  /** Linhas como listas (ordem das colunas). */
  async values(sql: string, params?: readonly unknown[]): Promise<unknown[][]> {
    return (await raw(sql, params, "rows")).rows;
  },

  /** Comandos (INSERT/UPDATE/DELETE/DDL). */
  async execute(sql: string, params?: readonly unknown[]): Promise<{ rowsAffected: number; lastInsertId: number | null }> {
    const { rowsAffected, lastInsertId } = await raw(sql, params, "execute");
    return { rowsAffected, lastInsertId };
  },

  /** Template seguro: cada `${valor}` vira parâmetro, nunca SQL. */
  sql<T = Row>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> {
    const dialect = db.dialect();
    const text = strings.reduce((acc, part, i) => acc + placeholder(dialect, i) + part);
    return db.query<T>(text, values);
  },

  /**
   * Tudo dentro de `fn` (inclusive queries do Drizzle) usa a mesma transação.
   * Confirma se `fn` terminar; desfaz se lançar. Aninhar reaproveita a externa.
   */
  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    const variable = txVariable();
    if (variable.get() !== undefined) return fn();
    const tx = await host().db.begin();
    let result: T;
    try {
      result = await withValue(variable, tx, fn);
    } catch (error) {
      await host().db.finish(tx, false);
      throw error;
    }
    await host().db.finish(tx, true);
    return result;
  },
};
