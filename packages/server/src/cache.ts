// Cache compartilhado por todos os isolates (em Rust: moka na frente e, se
// configurado, Redis ou disco atrás) e invalidação das páginas ISR.
//
// `get` é síncrono e lê só a memória desta instância; `lookup` e `wrap`
// consultam também o store compartilhado (`cache.store` na config). As
// escritas e as invalidações chegam ao store e às outras réplicas sozinhas.
//
//   const cotacao = await cache.wrap("cotacao:usd", () => buscar(), { ttl: 60, tags: ["cotacao"] });
//   revalidateTag("tarefas");   // numa action, depois de gravar
//
// `"use cache"` numa função async (ou num componente) é açúcar sobre isto: ver
// `use-cache.ts`.

import { i18nConfig, localeOf } from "@oxact/router/i18n";
import { isDraftRequest } from "./headers.ts";

// Draft mode (preview): a requisição não lê nem grava o cache compartilhado
// (memória, Redis, disco) nem publica invalidação para as outras réplicas.
// `get`/`lookup` não acham nada, `set`/`delete` e `revalidate*` não fazem
// nada, e `wrap` calcula na hora.
let warned = false;
function draft(api: string): boolean {
  if (!isDraftRequest()) return false;
  if (!warned && (api === "revalidateTag" || api === "revalidatePath")) {
    warned = true;
    console.warn(`[oxact] ${api}() ignorado em draft mode: o preview não invalida o cache publicado`);
  }
  return true;
}

interface HostCache {
  get(key: string): string | null;
  /** Memória e, se houver, o store compartilhado (Redis, disco). */
  load(key: string): Promise<string | null>;
  set(key: string, json: string, ttlSecs: number, tags: string[]): void;
  delete(key: string): void;
  revalidate(tags: string[], paths: string[]): void;
}

function host(): HostCache {
  const value = (globalThis as unknown as { __oxact_host?: { cache: HostCache } }).__oxact_host;
  if (!value) throw new Error("@oxact/server/cache só funciona no servidor");
  return value.cache;
}

export interface CacheOptions {
  /** Segundos (padrão: 60). */
  ttl?: number;
  tags?: string[];
}

// Chamadas simultâneas do mesmo `wrap` neste isolate compartilham a promise.
const pending = new Map<string, Promise<unknown>>();
/** Quantos cálculos de cache começaram neste isolate (ver `cacheFills`). */
let fillsStarted = 0;

/**
 * Cálculos de cache em andamento. O prerender do shell do PPR (ADR-0017)
 * espera os que ele mesmo começou e renderiza de novo: na segunda passada o
 * dado vem do cache, entra no shell e não vira buraco.
 */
export function cacheFills(): { started: number; pending: Promise<unknown>[] } {
  return { started: fillsStarted, pending: [...pending.values()] };
}

/**
 * Devolve do cache ou calcula uma vez por chave neste isolate (as chamadas
 * simultâneas esperam a mesma promise). `store` recebe o valor calculado e
 * devolve o que vai para o cache.
 */
export function fillOnce<T>(key: string, compute: () => Promise<T>): Promise<T> {
  let promise = pending.get(key) as Promise<T> | undefined;
  if (!promise) {
    fillsStarted++;
    promise = (async () => {
      try {
        return await compute();
      } finally {
        pending.delete(key);
      }
    })();
    pending.set(key, promise);
  }
  return promise;
}

export const cache = {
  get<T>(key: string): T | undefined {
    if (draft("get")) return undefined;
    const json = host().get(key);
    return json === null ? undefined : (JSON.parse(json) as T);
  },

  set(key: string, value: unknown, options: CacheOptions = {}): void {
    if (draft("set")) return;
    host().set(key, JSON.stringify(value ?? null), options.ttl ?? 60, options.tags ?? []);
  },

  delete(key: string): void {
    if (draft("delete")) return;
    host().delete(key);
  },

  /** Como `get`, consultando também o store compartilhado (Redis, disco). */
  async lookup<T>(key: string): Promise<T | undefined> {
    if (draft("lookup")) return undefined;
    const json = await host().load(key);
    return json === null ? undefined : (JSON.parse(json) as T);
  },

  /** Devolve do cache ou calcula, guarda e devolve. */
  async wrap<T>(key: string, compute: () => Promise<T> | T, options: CacheOptions = {}): Promise<T> {
    // Draft mode: o rascunho nunca sai nem entra no cache compartilhado.
    if (draft("wrap")) return JSON.parse(JSON.stringify((await compute()) ?? null)) as T;
    const hit = cache.get<T>(key);
    if (hit !== undefined) return hit;
    return fillOnce(key, async () => {
      // Outra réplica (ou o boot, no disco) pode já ter o valor.
      const shared = await cache.lookup<T>(key);
      if (shared !== undefined) return shared;
      const value = await compute();
      cache.set(key, value, options);
      return JSON.parse(JSON.stringify(value ?? null)) as T;
    });
  },
};

export { cacheLife, cacheTag } from "./use-cache.ts";
export type { CacheLife, CacheProfile } from "./use-cache.ts";

/** Invalida dados e páginas ISR com estas tags. */
export function revalidateTag(...tags: string[]): void {
  if (draft("revalidateTag")) return;
  host().revalidate(tags, []);
}

/**
 * Invalida as páginas ISR destes caminhos (qualquer query). Com i18n, um
 * caminho sem locale (`/sobre`) invalida cada locale (`/pt/sobre`,
 * `/en/sobre`): cada um é outra entrada, aqui, no Redis/disco e nas réplicas.
 */
export function revalidatePath(...paths: string[]): void {
  if (draft("revalidatePath")) return;
  host().revalidate([], localizedPaths(paths));
}

function localizedPaths(paths: string[]): string[] {
  const config = i18nConfig();
  if (!config) return paths;
  const out = new Set<string>();
  for (const path of paths) {
    out.add(path);
    if (!path.startsWith("/") || localeOf(path, config)) continue;
    for (const locale of config.locales) out.add(`/${locale}${path === "/" ? "" : path}`);
  }
  return [...out];
}
