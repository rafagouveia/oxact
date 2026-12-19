// A página pesada do benchmark como shell e um buraco lento (50 ms), como em
// benchmarks/oxact-app/app/_ppr/vitrine.tsx. A mesma nos três apps do
// Next (next-app, next-ppr-app e vinext-app); benchmarks/ppr.mjs mede.
import { connection } from "next/server";
import { Suspense } from "react";
import { BenchPage } from "../bench-page";

async function Lento() {
  // Lê a requisição: no PPR (cacheComponents) isso fica fora do shell.
  await connection();
  await new Promise((resolve) => setTimeout(resolve, 50));
  return <p id="buraco">conteúdo desta requisição</p>;
}

export function Vitrine() {
  return (
    <>
      <BenchPage />
      <Suspense fallback={<p id="buraco">carregando…</p>}>
        <Lento />
      </Suspense>
    </>
  );
}
