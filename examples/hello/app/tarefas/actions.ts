"use server";

import { action } from "@oxact/server/actions";
import { revalidateTag } from "@oxact/server/cache";
import { z } from "zod";
import { orm, prepararBanco } from "../_db";
import { tarefas } from "../_db/schema";

export const criarTarefa = action(
  { input: z.object({ titulo: z.string().trim().min(3).max(80) }), policy: "authenticated" },
  async ({ titulo }, { session }) => {
    await prepararBanco();
    const [tarefa] = await orm
      .insert(tarefas)
      .values({ titulo, autor: session.user ?? "?", criadaEm: new Date().toISOString() })
      .returning();
    revalidateTag("tarefas");
    return tarefa;
  },
);
