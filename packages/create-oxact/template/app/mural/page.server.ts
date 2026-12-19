import { cache } from "@oxact/server/cache";

// Os dados vêm do servidor; o navegador nunca importa este arquivo.
export function loader() {
  return { recados: cache.get<string[]>("mural") ?? [] };
}

export type Data = ReturnType<typeof loader>;
