// Só o servidor importa esta pasta (page.server.ts e actions "use server").
import { db } from "@oxact/server/db";
import { drizzleProxy } from "@oxact/server/drizzle";
import { count } from "drizzle-orm";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema";

export const orm = drizzle(drizzleProxy(), { schema });

// Demonstração: cria a tabela e alguns dados na primeira vez.
let ready: Promise<void> | undefined;
export function prepararBanco(): Promise<void> {
  ready ??= (async () => {
    await db.execute(`create table if not exists tarefas (
      id integer primary key autoincrement,
      titulo text not null,
      autor text not null,
      criada_em text not null
    )`);
    const [{ total }] = await orm.select({ total: count() }).from(schema.tarefas);
    if (total === 0) {
      const agora = new Date().toISOString();
      await db.transaction(async () => {
        for (const titulo of ["Rotas por arquivos", "Server actions", "Deploy de um arquivo"]) {
          await orm.insert(schema.tarefas).values({ titulo, autor: "sistema", criadaEm: agora });
        }
      });
    }
  })();
  return ready;
}
