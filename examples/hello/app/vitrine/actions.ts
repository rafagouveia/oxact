"use server";

import { action } from "@oxact/server/actions";
import { revalidateTag } from "@oxact/server/cache";
import { z } from "zod";

// Troca o shell da vitrine: o próximo acesso pré-renderiza de novo.
export const novaVersao = action({ input: z.object({}), policy: "public" }, () => {
  revalidateTag("vitrine");
});
