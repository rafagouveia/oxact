import type { PageProps } from "@oxact/client";
import type { Data } from "./page.server";

export default function TarefaPage({ data }: PageProps<Data>) {
  const { tarefa } = data;
  return (
    <main>
      <h1 id="titulo">Tarefa {tarefa.id}</h1>
      <p>{tarefa.titulo}</p>
      <p>
        por {tarefa.autor} em <time dateTime={tarefa.criadaEm}>{tarefa.criadaEm.slice(0, 10)}</time>
      </p>
    </main>
  );
}
