import { Dynamic, Link, useSession } from "@oxact/client";
import type { LayoutProps, Metadata } from "@oxact/client";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: "https://exemplo.com",
  // As páginas filhas viram "Sobre · oxact".
  title: { default: "oxact · hello", template: "%s · oxact" },
  description: "Exemplo do oxact: React renderizado no V8 dentro do Rust.",
  openGraph: { siteName: "oxact hello", type: "website" },
};

export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="pt-BR">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body>
        <nav>
          <Link href="/">Início</Link>
          <Link href="/sobre">Sobre</Link>
          <Link href="/tarefas">Tarefas</Link>
          <Link href="/precos">Preços</Link>
          <Link href="/docs/guia/rotas">Docs</Link>
          <Link href="/midia">Mídia</Link>
          {/* Depende da sessão: nas páginas com PPR vira um buraco, e o shell
              mostra o fallback (ADR-0017). Nas outras, renderiza direto. */}
          <Dynamic
            fallback={
              <Link id="usuario" href="/conta">
                Entrar
              </Link>
            }
          >
            <UserBadge />
          </Dynamic>
        </nav>
        {children}
      </body>
    </html>
  );
}

function UserBadge() {
  const session = useSession();
  return (
    <Link id="usuario" href="/conta">
      {session ? `@${session.user}` : "Entrar"}
    </Link>
  );
}
