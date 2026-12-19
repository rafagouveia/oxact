import type { LoaderArgs, PageCache } from "@oxact/client";
import { asc } from "drizzle-orm";
import { orm, prepararBanco } from "../_db";
import { tarefas } from "../_db/schema";

// ISR: o HTML fica em cache por 30 s; criar uma tarefa invalida a tag na hora.
export const cache: PageCache = { revalidate: 30, tags: ["tarefas"] };

export async function loader(_args: LoaderArgs) {
  await prepararBanco();
  return { tarefas: await orm.select().from(tarefas).orderBy(asc(tarefas.id)) };
}

export type Data = Awaited<ReturnType<typeof loader>>;
