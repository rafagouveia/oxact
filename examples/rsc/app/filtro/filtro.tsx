"use client";

import { useState } from "react";

// O nome exportado coincide com o de uma fronteira interna. A identidade inclui o módulo.
export function RouteBoundary({ items }: { items: string[] }) {
  const [query, setQuery] = useState("");
  const visible = items.filter((item) => item.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <>
      <label htmlFor="filtro">Filtrar frutas</label>
      <input id="filtro" type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
      <button type="button" onClick={() => setQuery("")}>Limpar filtro</button>
      <p role="status">{visible.length} de {items.length}</p>
      <ul>{visible.map((item) => <li key={item}>{item}</li>)}</ul>
    </>
  );
}
