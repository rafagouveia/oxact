import { Suspense } from "react";
import { Counter } from "../_components/counter";
import { Like } from "../_components/like";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Server Component async: busca dados no servidor, sem endpoint extra.
async function Lenta() {
  await wait(150);
  return <p id="lenta">Dado lento, chegou depois por streaming.</p>;
}

export default async function Page() {
  await wait(5);
  const itens = ["Flight", "Suspense", "hidratação", "navegação"];
  return (
    <main>
      <h1 id="inicio">Server Components no oxact</h1>
      <ul>
        {itens.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <div className="card">
        <Counter start={1} />
        <Like total={0} />
      </div>
      <Suspense fallback={<p id="carregando">carregando…</p>}>
        <Lenta />
      </Suspense>
    </main>
  );
}
