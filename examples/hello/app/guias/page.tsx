import { Link } from "@oxact/client";
import { GUIAS } from "./_conteudo";

export const metadata = { title: "Guias" };

export default function GuiasPage() {
  return (
    <main>
      <h1 id="titulo">Guias</h1>
      <ul>
        {Object.entries(GUIAS).map(([slug, guia]) => (
          <li key={slug}>
            <Link href={`/guias/${slug}`}>{guia.titulo}</Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
