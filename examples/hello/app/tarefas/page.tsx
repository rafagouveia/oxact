import { Link, type PageProps } from "@oxact/client";
import { NovaTarefa } from "./nova-tarefa";
import type { Data } from "./page.server";

export default function TarefasPage({ data }: PageProps<Data>) {
  return (
    <main>
      <h1 id="titulo">Tarefas</h1>
      <ul id="lista">
        {data.tarefas.map((t) => (
          <li key={t.id}>
            <Link href={`/tarefas/${t.id}`}>{t.titulo}</Link>
          </li>
        ))}
        <li>
          <Link href="/tarefas/99">Tarefa inexistente (404)</Link>
        </li>
      </ul>
      <NovaTarefa />
    </main>
  );
}
