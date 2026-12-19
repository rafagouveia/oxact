import type { ReactNode } from "react";
import { BenchPage } from "./bench-page";
import { LightPage } from "./light-page";

// Referência sem framework: só o react-dom/server, sem roteador, sem
// hidratação e sem JS no cliente. É o teto do que o runtime JS faz sozinho.
export function Document({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <head>
        <meta charSet="utf-8" />
        <title>bench</title>
      </head>
      <body>{children}</body>
    </html>
  );
}

export function pageFor(path: string): ReactNode | null {
  if (path === "/") return <BenchPage />;
  if (path === "/leve") return <LightPage />;
  return null;
}
