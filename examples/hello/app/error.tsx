import type { ErrorProps } from "@oxact/client";

export default function ErrorPage({ error, reset }: ErrorProps) {
  return (
    <main>
      <h1>Algo deu errado</h1>
      <p>{error.message}</p>
      <button type="button" onClick={reset}>
        Tentar de novo
      </button>
    </main>
  );
}
