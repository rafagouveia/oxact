"use client";
import { useState } from "react";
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
      <td>{String(row.score)}</td>
      <td>
        {row.tags.map((tag) => (
          <Tag key={tag} label={tag} />
        ))}
      </td>
    </tr>
  );
}

export default function Table() {
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState(0);
  const rows = ROWS.filter(row => row.name.toLowerCase().includes(query.trim().toLowerCase()));
  if (order) rows.sort((a, b) => order * (b.score - a.score));
  return (
    <main>
      <h1>Benchmark de SSR</h1>
      <section>
        <label>Filtrar por nome <input type="search" value={query} onChange={e => setQuery(e.target.value)} /></label>
        <button type="button" onClick={() => setOrder(order === 1 ? -1 : 1)}>
          {order === 1 ? "Menor pontuação" : "Maior pontuação"}
        </button>
        <button type="button" onClick={() => { setQuery(""); setOrder(0); }}>Limpar</button>
        <output>{rows.length} resultados</output>
      </section>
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
          {rows.map((row) => (
            <UserRow key={row.id} row={row} />
          ))}
        </tbody>
      </table>
    </main>
  );
}
