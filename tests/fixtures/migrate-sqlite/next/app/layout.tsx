import Link from "next/link";
import type { ReactNode } from "react";
import "./style.css";

export default function Layout({children}:{children:ReactNode}) {
  return <html lang="pt-BR"><head><title>Caderno particular</title></head><body>
    <a href="#conteudo">Pular para o conteúdo</a>
    <nav aria-label="Principal">
      <Link href="/notas" prefetch={false}>Minhas notas</Link>
      <Link href="/ajuda">Ajuda</Link>
    </nav>
    <main id="conteudo">{children}</main>
  </body></html>;
}
