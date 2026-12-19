import type { PageProps } from "@oxact/client";
import type { Data } from "./page.server";

export default function StatsPage({ data }: PageProps<Data>) {
  return (
    <main>
      <h1 id="titulo">Estatísticas</h1>
      <p id="total">{data.total} tarefas</p>
      <p id="idioma">Idioma: {data.idioma}</p>
      <ul>
        {data.porAutor.map((linha) => (
          <li key={linha.autor}>
            {linha.autor}: {linha.total}
          </li>
        ))}
      </ul>
    </main>
  );
}
