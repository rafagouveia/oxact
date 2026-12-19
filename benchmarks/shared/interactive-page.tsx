"use client";
// Página com uma ilha interativa (um contador): mede o JS que cada framework
// manda para uma página que precisa hidratar. "use client" faz dela o único
// componente cliente nos modos RSC (Next, Vinext e oxact com rsc: true).
// Copiada para cada app por benchmarks/shared/preparar.mjs; edite só este arquivo.
import { useState } from "react";

export function InteractivePage() {
  const [count, setCount] = useState(0);
  return (
    <main>
      <h1>Contador</h1>
      <p>Uma página com estado: precisa de JS no navegador.</p>
      <button type="button" onClick={() => setCount((c) => c + 1)}>
        Cliques: {count}
      </button>
    </main>
  );
}
