// Typed routes. O plugin do Vite gera `.oxact/routes.d.ts`, que preenche
// `Oxact.Routes` com cada rota de `app/`. Sem esse arquivo no `tsconfig`,
// a interface fica vazia e `Href` é só `string` (nada muda para quem não usa).

import type { Params } from "./types";

declare global {
  // biome-ignore lint/style/noNamespace: a interface precisa ser global para o `.d.ts` gerado aumentá-la sem resolver pacotes.
  namespace Oxact {
    /** Rotas do app, preenchidas pelo `.d.ts` gerado. Não declare à mão. */
    // biome-ignore lint/suspicious/noEmptyInterface: aumentada pelo arquivo gerado.
    interface Routes {}
  }
}

/** Uma rota do app (`"/tarefas/[id]"`), ou `never` sem typed routes. */
export type RouteKey = keyof Oxact.Routes;

type Entry<K extends RouteKey> = Oxact.Routes[K] extends {
  params: infer P;
  href: infer H;
  data: infer D;
}
  ? { params: P; href: H; data: D }
  : never;

/** URLs das rotas, como template literal types (`/tarefas/${string}`). */
export type RoutePath = { [K in RouteKey]: Entry<K>["href"] }[RouteKey] & string;

/** Destinos fora do app, sempre aceitos. */
export type ExternalHref =
  | `http://${string}`
  | `https://${string}`
  | `//${string}`
  | `mailto:${string}`
  | `tel:${string}`
  | `#${string}`
  | `?${string}`;

/**
 * Destino de `Link`, `router.push` e `redirect()`: com typed routes, uma rota
 * do app (com query ou hash opcionais) ou um endereço externo; sem, `string`.
 */
export type Href = [RouteKey] extends [never]
  ? string
  : RoutePath | `${RoutePath}?${string}` | `${RoutePath}#${string}` | ExternalHref;

/** Parâmetros de uma rota: `RouteParams<"/tarefas/[id]">` é `{ id: string }`. */
export type RouteParams<K extends RouteKey> = Entry<K>["params"];

/** O que o `loader` do `page.server.ts` da rota devolve. */
export type RouteData<K extends RouteKey> = Entry<K>["data"];

/** Confere um destino montado em tempo de execução (ex.: vindo de uma API). */
export function href(value: string): Href {
  return value as Href;
}

/** Props da página quando o primeiro argumento de `PageProps` é uma rota. */
export interface TypedPageProps<K extends RouteKey, Data> {
  params: RouteParams<K>;
  searchParams: URLSearchParams;
  data: Data;
}

/** Props da página sem rota tipada (o argumento é o tipo dos dados). */
export interface UntypedPageProps<Data> {
  params: Params;
  searchParams: URLSearchParams;
  /** O que o `loader` de `page.server.ts` devolveu (ou `undefined`). */
  data: Data;
}
