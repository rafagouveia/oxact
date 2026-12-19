import { headers } from "@oxact/server/headers";
import { OxactDialect } from "@oxact/server/kysely";
import { Kysely, sql } from "kysely";
import { prepararBanco } from "../_db";

interface Database {
  tarefas: { id: number; titulo: string; autor: string; criada_em: string };
}

// O mesmo banco, agora pelo Kysely.
const kysely = new Kysely<Database>({ dialect: new OxactDialect({ dialect: "sqlite" }) });

export async function loader() {
  await prepararBanco();
  const porAutor = await kysely
    .selectFrom("tarefas")
    .select(["autor", sql<number>`count(*)`.as("total")])
    .groupBy("autor")
    .orderBy("autor")
    .execute();
  // Transação nativa do Kysely: a conexão fica presa até o commit.
  const total = await kysely.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("tarefas").select(sql<number>`count(*)`.as("n")).executeTakeFirstOrThrow();
    return row.n;
  });
  // Ler headers deixa a página dinâmica (fora do ISR).
  const idioma = (await headers()).get("accept-language") ?? "não informado";
  return { porAutor, total, idioma };
}

export type Data = Awaited<ReturnType<typeof loader>>;
