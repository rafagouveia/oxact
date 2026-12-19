import { type LayoutProps, Link } from "@oxact/client";
import "./globals.css";

export const metadata = { title: "Meu app Oxact" };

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
          <Link href="/mural">Mural</Link>
          <Link href="/sobre">Sobre</Link>
        </nav>
        {children}
      </body>
    </html>
  );
}
