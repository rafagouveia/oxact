import { Link } from "@oxact/client";

export const metadata = { title: "Não encontrado" };

export default function NotFound() {
  return (
    <main>
      <h1 id="titulo">Página não encontrada</h1>
      <Link href="/">Voltar ao início</Link>
    </main>
  );
}
