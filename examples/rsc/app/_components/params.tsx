"use client";

import { useParams, usePathname } from "@oxact/client";

// Hooks do router dentro de um Client Component de uma página RSC.
export function ParamsView() {
  const params = useParams();
  return (
    <p id="params">
      {usePathname()} {JSON.stringify(params)}
    </p>
  );
}
