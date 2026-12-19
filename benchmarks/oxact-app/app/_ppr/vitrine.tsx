// Fase 15 (ADR-0017): a página pesada do benchmark como shell e um buraco
// lento (50 ms, um banco remoto, por exemplo). A mesma página em três rotas:
// PPR (/ppr), SSR com streaming (/ppr-ssr) e ISR (/ppr-isr).
import { Dynamic } from "@oxact/client";
import { Suspense, use } from "react";
import { BenchPage } from "../bench-page";

function Lento() {
  // Uma promise nova por renderização: no servidor, o React guarda a do
  // primeiro render da tarefa e a reusa na volta.
  use(new Promise((resolve) => setTimeout(resolve, 50)));
  return <p id="buraco">conteúdo desta requisição</p>;
}

export function Vitrine({ ppr }: { ppr: boolean }) {
  const fallback = <p id="buraco">carregando…</p>;
  return (
    <>
      <BenchPage />
      {ppr ? (
        <Dynamic fallback={fallback}>
          <Lento />
        </Dynamic>
      ) : (
        <Suspense fallback={fallback}>
          <Lento />
        </Suspense>
      )}
    </>
  );
}
