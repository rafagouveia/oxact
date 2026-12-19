import type { PageProps } from "@oxact/client";

export default function DocsPage({ params, searchParams }: PageProps) {
  const slug = params.slug as string[];
  return (
    <main>
      <h1 id="titulo">Docs: {slug.join(" / ")}</h1>
      <p>Busca: {searchParams.get("q") ?? "nenhuma"}</p>
    </main>
  );
}
