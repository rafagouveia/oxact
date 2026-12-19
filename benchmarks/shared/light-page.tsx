// Página mínima: mede o custo fixo do framework por requisição.
// Copiada para cada app por benchmarks/run.sh; edite só este arquivo.

export function LightPage() {
  return (
    <main>
      <h1>Olá</h1>
      <p>Página leve, sem dados.</p>
      <a href="/">Início</a>
    </main>
  );
}
