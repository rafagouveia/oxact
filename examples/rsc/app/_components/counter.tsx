"use client";

import { useState } from "react";

// Client Component: o único JS de várias páginas.
export function Counter({ start = 0 }: { start?: number }) {
  const [count, setCount] = useState(start);
  return (
    <button id="contador" type="button" onClick={() => setCount((c) => c + 1)}>
      cliques: {count}
    </button>
  );
}
