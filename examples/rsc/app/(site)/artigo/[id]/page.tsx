import type { PageProps } from "@oxact/client";
import { ParamsView } from "../../../_components/params";

export default function Artigo({ data }: PageProps<{ id: string; titulo: string }>) {
  return (
    <main>
      <h1 id="artigo">{data.titulo}</h1>
      <ParamsView />
    </main>
  );
}
