// `"use cache"` (Fase 15): açúcar sobre `cache.wrap`, não uma matriz de cache
// nova. O plugin do Vite troca o corpo de cada função marcada por uma chamada
// a `cacheFunction`:
//
//   export async function produtos(categoria: string) {
//     "use cache";
//     cacheLife("minutes");
//     cacheTag("produtos");
//     return db.query("...", [categoria]);
//   }
//
// - A chave é o id da função (arquivo + nome + hash do módulo) mais os
//   argumentos serializados. Só funções do nível do módulo: uma closure
//   capturaria valores que a chave não vê (erro de build).
// - Lá dentro, sessão, `headers()`, `cookies()` e `connection()` são erro: o
//   resultado é compartilhado entre usuários.
// - `cacheLife` dá o prazo (velho depois de `revalidate`, servido enquanto um
//   cálculo novo roda; some depois de `expire`); `cacheTag` dá as tags do
//   `revalidateTag`. Nada além disso: sem `unstable_cache`, `updateTag` nem
//   `refresh`.

import { argsKey } from "@oxact/router/cache-key";
import { cache, fillOnce } from "./cache.ts";
import { currentCacheScope, createRequestContext, isDraftRequest, runWithRequest, trustedRawHeaders } from "./headers.ts";

/** Prazos em segundos. */
export interface CacheLife {
  /** Depois disso o valor fica velho: ainda é servido, e um cálculo novo começa. */
  revalidate: number;
  /** Depois disso o valor some (o próximo uso espera o cálculo). */
  expire: number;
}

export type CacheProfile = "seconds" | "minutes" | "hours" | "days" | "weeks" | "max" | "default";

/** Presets (os nomes do Next, com o nosso `revalidate`/`expire`). */
export const CACHE_PROFILES: Record<CacheProfile, CacheLife> = {
  seconds: { revalidate: 1, expire: 60 },
  minutes: { revalidate: 60, expire: 3600 },
  hours: { revalidate: 3600, expire: 86_400 },
  days: { revalidate: 86_400, expire: 604_800 },
  weeks: { revalidate: 604_800, expire: 2_592_000 },
  max: { revalidate: 2_592_000, expire: 31_536_000 },
  default: { revalidate: 900, expire: 86_400 },
};

/** O que `cacheLife`/`cacheTag` escrevem durante um cálculo. */
export interface CacheScope extends CacheLife {
  tags: string[];
}

function newScope(): CacheScope {
  return { ...CACHE_PROFILES.default, tags: [] };
}

const onServer = () => typeof (globalThis as { __oxact_host?: unknown }).__oxact_host !== "undefined";

function scopeFor(api: string): CacheScope | null {
  const scope = currentCacheScope();
  if (scope) return scope;
  // No navegador (um componente "use cache" hidratando) não há cache: nada a fazer.
  if (!onServer()) return null;
  throw new Error(`${api}() só funciona dentro de uma função ou componente "use cache"`);
}

/** Prazo do resultado desta função `"use cache"`. */
export function cacheLife(profile: CacheProfile | Partial<CacheLife>): void {
  const scope = scopeFor("cacheLife");
  if (!scope) return;
  const life = typeof profile === "string" ? CACHE_PROFILES[profile] : profile;
  if (!life) throw new Error(`cacheLife: perfil desconhecido "${String(profile)}"`);
  const revalidate = Math.max(0, Number(life.revalidate ?? scope.revalidate));
  const expire = Math.max(revalidate, Number(life.expire ?? Math.max(scope.expire, revalidate)));
  if (!Number.isFinite(revalidate) || !Number.isFinite(expire)) throw new Error("cacheLife: prazos precisam ser números");
  scope.revalidate = revalidate;
  scope.expire = expire;
}

/** Tags para `revalidateTag` invalidar este resultado. */
export function cacheTag(...tags: string[]): void {
  const scope = scopeFor("cacheTag");
  if (!scope) return;
  for (const tag of tags) {
    if (typeof tag !== "string" || tag.length === 0 || tag.length > 256) throw new Error("cacheTag: tag inválida");
    if (!scope.tags.includes(tag)) scope.tags.push(tag);
  }
}

/** Roda `fn` como cálculo de `"use cache"`: sem requisição, com um escopo novo. */
export function runInCacheScope<T>(what: string, scope: CacheScope, fn: () => T): T {
  // Herda só o draft mode e o locale (os dois vêm do Rust): um cache aninhado
  // em preview continua sem cache, e `getLocale()` funciona.
  return runWithRequest({ ...createRequestContext(trustedRawHeaders(), false), forbidden: what, cache: scope }, fn);
}

/** O locale entra na chave: cada locale é outro resultado (como no ISR). */
function localeKey(): string {
  const raw = trustedRawHeaders().split("\n");
  const at = raw.indexOf("x-oxact-locale");
  return at >= 0 ? raw[at + 1] : "";
}

interface Entry {
  /** O valor (JSON). */
  v: unknown;
  /** Quando foi calculado (ms). */
  t: number;
  /** `revalidate` em segundos. */
  r: number;
}

/** Recalculando em segundo plano (valor velho), por chave. */
const refreshing = new Set<string>();

/**
 * O corpo de uma função `"use cache"` (gerado pelo plugin). `id` é
 * `arquivo#nome@hash`; `fn` é a função original.
 */
export function cacheFunction<A extends unknown[], R>(
  id: string,
  self: unknown,
  args: A,
  fn: (this: unknown, ...args: A) => Promise<R> | R,
): Promise<R> {
  const what = `"use cache" (${id.split("@")[0]})`;
  // No navegador (módulo compartilhado) não há cache compartilhado.
  if (!onServer()) return Promise.resolve(fn.apply(self, args));
  let key: string;
  try {
    key = `rr:use-cache:${id}:${localeKey()}:${argsKey(args, what)}`;
  } catch (error) {
    return Promise.reject(error);
  }
  // Draft mode: calcula na hora, sem ler nem gravar o cache compartilhado
  // (nem dividir a promise com quem não está em preview).
  if (isDraftRequest()) {
    return (async () => {
      const value = await runInCacheScope(what, newScope(), () => fn.apply(self, args));
      return JSON.parse(JSON.stringify(value ?? null)) as R;
    })();
  }
  const compute = async (): Promise<R> => {
    const scope = newScope();
    const value = await runInCacheScope(what, scope, () => fn.apply(self, args));
    if (value !== null && typeof value === "object" && "$$typeof" in value) {
      throw new TypeError(`${what}: devolveu um elemento React; marque o componente com "use cache", não uma função que o devolve`);
    }
    const json = JSON.parse(JSON.stringify(value ?? null)) as R;
    const entry: Entry = { v: json, t: Date.now(), r: scope.revalidate };
    cache.set(key, entry, { ttl: Math.max(1, scope.expire), tags: scope.tags });
    return json;
  };
  const hit = cache.get<Entry>(key);
  if (hit !== undefined) {
    if (Date.now() - hit.t > hit.r * 1000 && !refreshing.has(key)) {
      // Velho: serve agora e recalcula atrás (uma vez por chave neste isolate).
      refreshing.add(key);
      fillOnce(key, compute)
        .catch((error: unknown) => console.error(`${what}: recálculo falhou; o valor velho continua`, error))
        .finally(() => refreshing.delete(key));
    }
    return Promise.resolve(hit.v as R);
  }
  return fillOnce(key, compute);
}
