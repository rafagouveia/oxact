import { Suspense, use, useState } from "react";
import { Counter } from "./_components/counter";
import { NameField } from "./_components/name-field";

export default function HomePage() {
  // Criada uma vez por requisição: a página não suspende, então o estado é estável.
  const [slow] = useState(
    () =>
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("dados que chegaram depois via streaming"), 300),
      ),
  );
  return (
    <main>
      <h1>React renderizado no V8 dentro do Rust</h1>
      <Counter />
      <NameField />
      <Suspense fallback={<p>Carregando dados lentos…</p>}>
        <SlowData promise={slow} />
      </Suspense>
    </main>
  );
}

// Simula um dado que demora: prova que o streaming envia o shell antes.
function SlowData({ promise }: { promise: Promise<string> }) {
  return <p id="slow">{use(promise)}</p>;
}
