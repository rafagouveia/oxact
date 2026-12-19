import { notFound } from "@oxact/client";
import { Suspense } from "react";

async function Sumiu(): Promise<never> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  notFound();
}

// notFound() dentro de um Suspense: o status (200) já saiu; o navegador
// mostra o not-found no lugar do trecho.
export default function Sinal() {
  return (
    <main>
      <h1 id="sinal">Sinal</h1>
      <Suspense fallback={<p>…</p>}>
        <Sumiu />
      </Suspense>
    </main>
  );
}
