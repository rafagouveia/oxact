// Drizzle sobre o banco do oxact, pelos drivers proxy do Drizzle:
//
//   import { drizzle } from "drizzle-orm/sqlite-proxy"; // ou pg-proxy / mysql-proxy
//   import { drizzleProxy } from "@oxact/server/drizzle";
//   export const orm = drizzle(drizzleProxy(), { schema });
//
// Transações: use `db.transaction(async () => { ...orm... })` de
// `@oxact/server/db`; todas as queries do Drizzle dentro dela vão na mesma
// conexão.

import { raw } from "./db";

type Method = "run" | "all" | "values" | "get" | "execute";

const TRANSACTION_STATEMENT = /^\s*(begin|commit|rollback|start\s+transaction)\b/i;

export function drizzleProxy() {
  return async (sql: string, params: unknown[], method: Method) => {
    if (TRANSACTION_STATEMENT.test(sql)) {
      throw new Error("use db.transaction(async () => ...) de @oxact/server/db para transações com Drizzle");
    }
    if (method === "run" || method === "execute") {
      const result = await raw(sql, params, method === "execute" ? "rows" : "execute");
      // pg-proxy "execute" espera linhas como objetos.
      if (method === "execute") {
        return {
          rows: result.rows.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, row[i]]))),
        };
      }
      return { rows: [] };
    }
    const result = await raw(sql, params, "rows");
    // "get" é uma linha só; "all"/"values" são listas de listas.
    return { rows: method === "get" ? (result.rows[0] ?? []) : result.rows };
  };
}
