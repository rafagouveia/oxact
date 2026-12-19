"use client";

export default function Erro({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <div>
      <h1>Algo deu errado</h1>
      <p>{error.message}</p>
      <button onClick={reset}>Tentar de novo</button>
    </div>
  );
}
