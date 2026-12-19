import { cookies, headers } from "@oxact/server/headers";
import { Suspense } from "react";

export const metadata = { title: "Tema" };

export default function TemaPage() {
  return (
    <main>
      <h1 id="titulo">Tema</h1>
      <p id="estatico">parte estática, a mesma para todos</p>
      <Suspense fallback={<p id="tema">…</p>}>
        <Preferencia />
      </Suspense>
    </main>
  );
}

// Lê a requisição: no prerender do shell vira buraco, nunca entra no cache.
function Preferencia() {
  const tema = cookies().get("tema")?.value ?? "claro";
  const eco = headers().get("x-eco") ?? "-";
  return (
    <p id="tema">
      tema {tema}, eco {eco}
    </p>
  );
}
