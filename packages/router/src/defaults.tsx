// Páginas padrão (sem hooks): servem ao SSR, ao navegador e aos Server
// Components (ADR-0014), onde `tree.tsx` não pode ser importado.

import type { CSSProperties } from "react";
import type { ErrorProps } from "./types";

// Páginas padrão do framework: textos neutros, em inglês. Cada uma é trocada
// pelo arquivo correspondente em `app/` (not-found, forbidden, unauthorized,
// error, global-error).

const STATUS_STYLE: CSSProperties = {
  fontFamily: "system-ui, sans-serif",
  padding: "4rem 1.5rem",
  textAlign: "center",
};

function StatusPage({ code, message }: { code: number; message: string }) {
  return (
    <main style={STATUS_STYLE}>
      <h1>{code}</h1>
      <p>{message}</p>
    </main>
  );
}

export function DefaultNotFound() {
  return <StatusPage code={404} message="This page could not be found." />;
}

export function DefaultForbidden() {
  return <StatusPage code={403} message="You don't have permission to access this page." />;
}

export function DefaultUnauthorized() {
  return <StatusPage code={401} message="You need to sign in to access this page." />;
}

export function DefaultError(_props: Partial<ErrorProps>) {
  return <StatusPage code={500} message="Internal Server Error" />;
}

/** Documento inteiro quando nem o layout raiz renderiza (sem `global-error.tsx`). */
export function DefaultGlobalError(_props: Partial<ErrorProps>) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>500: Internal Server Error</title>
      </head>
      <body>
        <StatusPage code={500} message="Internal Server Error" />
      </body>
    </html>
  );
}


/** Título das páginas especiais (404, 403, 401). */
export const SPECIAL_TITLES = {
  404: "404: This page could not be found.",
  403: "403: Forbidden",
  401: "401: Unauthorized",
} as const;
