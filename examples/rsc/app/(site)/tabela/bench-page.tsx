// Página idêntica nos dois frameworks: SSR puro de CPU, sem espera artificial.
// Copiada para cada app por benchmarks/run.sh; edite só este arquivo.

type Row = { id: number; name: string; email: string; score: number; tags: string[] };

const ROWS: Row[] = Array.from({ length: 300 }, (_, i) => ({
  id: i + 1,
  name: `Usuário ${i + 1}`,
  email: `usuario${i + 1}@exemplo.com`,
  score: (i * 7919) % 1000,
  tags: ["alpha", "beta", "gamma", "delta"].slice(0, (i % 4) + 1),
}));

function Tag({ label }: { label: string }) {
  return <span className={`tag tag-${label}`}>{label}</span>;
}

function UserRow({ row }: { row: Row }) {
  return (
    <tr className={row.score > 500 ? "high" : "low"}>
      <td>{row.id}</td>
      <td>
        <strong>{row.name}</strong>
      </td>
      <td>
        <a href={`mailto:${row.email}`}>{row.email}</a>
      </td>
      <td>{row.score.toLocaleString("pt-BR")}</td>
      <td>
        {row.tags.map((tag) => (
          <Tag key={tag} label={tag} />
        ))}
      </td>
    </tr>
  );
}

export function BenchPage() {
  return (
    <main>
      <h1>Benchmark de SSR</h1>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Nome</th>
            <th>E-mail</th>
            <th>Pontos</th>
            <th>Tags</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => (
            <UserRow key={row.id} row={row} />
          ))}
        </tbody>
      </table>
    </main>
  );
}
