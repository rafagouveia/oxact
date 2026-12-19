"use client";

import { useState } from "react";
import { curtir } from "./actions";

export function Like({ total }: { total: number }) {
  const [value, setValue] = useState(total);
  return (
    <button id="curtir" type="button" onClick={async () => setValue(await curtir({ quantas: 1 }))}>
      curtidas: {value}
    </button>
  );
}
