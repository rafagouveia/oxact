import type { LoaderArgs } from "@oxact/client";
import { notFound, redirect } from "@oxact/client";

const ARTIGOS: Record<string, string> = { "1": "Primeiro artigo", "2": "Segundo artigo" };

// O loader roda antes do Flight: status, 404 e redirect saem antes do primeiro byte.
export function loader({ params }: LoaderArgs) {
  const id = String(params.id);
  if (id === "velho") redirect("/artigo/2");
  const titulo = ARTIGOS[id];
  if (!titulo) notFound();
  return { id, titulo };
}

export async function generateMetadata({ data }: { data: { titulo: string } }) {
  return { title: data.titulo };
}
