import type { LayoutProps } from "@oxact/client";
import "./globals.css";

export const metadata = {
  title: { default: "oxact · RSC", template: "%s · RSC" },
  description: "React Server Components no oxact.",
};

// Server Component: não entra no bundle do navegador. Sem nenhum Client
// Component aqui, uma página sem "use client" (ex.: /estatica) sai sem JS.
export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="pt-BR">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body>{children}</body>
    </html>
  );
}
