// `next/cache` sobre `@oxact/server/cache` (cache em Rust, compartilhado
// pelos isolates).

import { connection } from "@oxact/server/headers";
import { cache, revalidatePath as nativeRevalidatePath, revalidateTag as nativeRevalidateTag } from "@oxact/server/cache";

/** Invalida dados e páginas com a tag. O perfil (`"max"`...) é ignorado: invalida na hora. */
export function revalidateTag(tag: string, _profile?: string | { expire?: number }): void {
  nativeRevalidateTag(tag);
}

/** Igual a `revalidateTag`. */
export function updateTag(tag: string): void {
  nativeRevalidateTag(tag);
}

/** Invalida as páginas ISR do caminho (`type` é aceito: o oxact invalida qualquer query). */
export function revalidatePath(path: string, _type?: "page" | "layout"): void {
  nativeRevalidatePath(path);
}

export const unstable_expireTag = (...tags: string[]) => {
  for (const tag of tags) nativeRevalidateTag(tag);
};
export const unstable_expirePath = (path: string) => nativeRevalidatePath(path);

/** Sem efeito: depois de toda action o oxact já recarrega os dados da rota. */
export function refresh(): void {}

/** A página sai do ISR (como `connection()`). Fora de uma requisição, não faz nada. */
export function unstable_noStore(): void {
  try {
    void connection();
  } catch {
    // Fora de uma requisição (ex.: no build): nada a marcar.
  }
}

/** Um ano: `revalidate: false` no Next (até invalidar por tag). */
const FOREVER = 365 * 24 * 60 * 60;

/**
 * `unstable_cache(fn, keyParts, { revalidate, tags })` → `cache.wrap`. Os
 * argumentos entram na chave e o resultado passa por JSON (como no Next).
 */
export function unstable_cache<Args extends unknown[], T>(
  fn: (...args: Args) => Promise<T> | T,
  keyParts: string[] = [],
  options: { revalidate?: number | false; tags?: string[] } = {},
): (...args: Args) => Promise<T> {
  const base = keyParts.length > 0 ? keyParts.join(",") : fn.toString();
  const ttl = options.revalidate === false || options.revalidate === undefined ? FOREVER : options.revalidate;
  return (...args: Args) =>
    cache.wrap(`next:${base}:${JSON.stringify(args)}`, () => fn(...args), { ttl: Math.max(1, ttl), tags: options.tags ?? [] });
}

// `"use cache"` é nativo (o plugin do oxact transforma a função): estes
// são os mesmos `cacheLife`/`cacheTag` de `@oxact/server/cache`.
export { cacheLife, cacheTag, cacheLife as unstable_cacheLife, cacheTag as unstable_cacheTag } from "@oxact/server/cache";
