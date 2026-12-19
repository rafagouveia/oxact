import { Link, type PageProps } from "@oxact/client";
import type { Data } from "./page.server";

export default function GuiaPage({ data }: PageProps<Data>) {
  return (
    <main>
      <h1 id="titulo">{data.titulo}</h1>
      <p>{data.resumo}</p>
      <p id="gerado">Gerado em {data.geradoEm}</p>
      <Link href="/guias">Todos os guias</Link>
    </main>
  );
}
