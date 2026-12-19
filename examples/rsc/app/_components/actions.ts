"use server";

import { action } from "@oxact/server/actions";
import { z } from "zod";

let curtidas = 0;

// Action do ADR-0003: JSON validado em Rust (schema, CSRF, rate limit) antes do JS.
export const curtir = action(
  { input: z.object({ quantas: z.number().int().min(1).max(10) }), policy: "public" },
  ({ quantas }) => {
    curtidas += quantas;
    return curtidas;
  },
);
