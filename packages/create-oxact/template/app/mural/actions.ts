"use server";

import { action } from "@oxact/server/actions";
import { cache } from "@oxact/server/cache";
import { z } from "zod";

// O Rust valida CSRF, rate limit e o schema antes de rodar isto.
export const deixarRecado = action(
  {
    input: z.object({ texto: z.string().trim().min(1).max(140) }),
    policy: "public",
    rateLimit: { max: 10, perSeconds: 60 },
  },
  ({ texto }) => {
    const recados = [texto, ...(cache.get<string[]>("mural") ?? [])].slice(0, 20);
    cache.set("mural", recados, { ttl: 3600 });
  },
);
