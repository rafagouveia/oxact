import { useState } from "react";

export default function Home() {
  const [count, setCount] = useState(0);
  return (
    <main>
      <h1>Olá, Oxact</h1>
      <p>Edite app/page.tsx: a tela atualiza na hora, sem perder o estado.</p>
      <button type="button" onClick={() => setCount((c) => c + 1)}>
        Cliques: {count}
      </button>
    </main>
  );
}
