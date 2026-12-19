import { type LoaderArgs, type MetadataArgs, notFound } from "@oxact/client";
import { eq } from "drizzle-orm";
import { orm, prepararBanco } from "../../_db";
import { tarefas } from "../../_db/schema";

export async function loader({ params }: LoaderArgs) {
  await prepararBanco();
  const id = Number(params.id);
  const [tarefa] = Number.isInteger(id) ? await orm.select().from(tarefas).where(eq(tarefas.id, id)) : [];
  if (!tarefa) notFound();
  return { tarefa };
}

export type Data = Awaited<ReturnType<typeof loader>>;

/** Título e Open Graph a partir dos dados do loader. */
export function generateMetadata({ data }: MetadataArgs) {
  const { tarefa } = data as Data;
  return { title: `Tarefa ${tarefa.id}`, openGraph: { title: tarefa.titulo } };
}
