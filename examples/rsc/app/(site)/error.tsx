"use client";

import type { ErrorProps } from "@oxact/client";

// No modo RSC o error.tsx é um Client Component (o `reset` roda no navegador).
export default function ErrorPage({ error, reset }: ErrorProps) {
  return (
    <main>
      <h1 id="erro">Algo deu errado</h1>
      <p>{error.message}</p>
      <button type="button" onClick={reset}>
        Tentar de novo
      </button>
    </main>
  );
}
