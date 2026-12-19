import type { ComponentType, ReactNode } from "react";
import type { Metadata, MetadataArgs, ResolvedMetadata, Viewport } from "./metadata";
import type { RouteData, RouteKey, TypedPageProps, UntypedPageProps } from "./typed-routes";


/** Um trecho da URL de uma rota. */
export type Segment =
  | { type: "static"; value: string }
  | { type: "dynamic"; name: string }
  | { type: "catchall"; name: string; optional: boolean };

export type Params = Record<string, string | string[]>;

/**
 * Props de uma página. `PageProps<Dados>` tipa os dados do loader;
 * `PageProps<"/tarefas/[id]">` (typed routes) tipa também os parâmetros e
 * infere os dados do `page.server.ts` da rota.
 */
export type PageProps<T = unknown, Data = never> = [T] extends [RouteKey]
  ? TypedPageProps<T & RouteKey, [Data] extends [never] ? RouteData<T & RouteKey> : Data>
  : UntypedPageProps<T>;

export interface LoaderArgs {
  params: Params;
  searchParams: URLSearchParams;
  url: URL;
  session: { user: string; data: Record<string, unknown> } | null;
}

/**
 * Quem pode ver a rota (`export const policy` no layout ou no
 * `page.server.ts`). Checada no Rust antes de qualquer JS da rota: sem sessão
 * → 401 (ou `redirect`), sem o papel → 403.
 */
export type RoutePolicy =
  | { type: "public" }
  | { type: "authenticated"; redirect?: string }
  | { type: "roles"; roles: string[]; redirect?: string };

/** Configuração de cache da página (ISR), em `page.server.ts`. */
export interface PageCache {
  /** Segundos até a página ser regenerada em segundo plano. */
  revalidate: number;
  /** Tags para invalidar com `revalidateTag()` nas actions. */
  tags?: string[];
  /**
   * Parâmetros de query que fazem parte da chave do cache (ex.: `["page"]`).
   * Os outros são ignorados: não criam entradas novas e não chegam ao loader.
   * Padrão: nenhum (a query inteira é ignorada).
   */
  query?: string[];
}

/** O que `page.server.ts` exporta. */
export interface ServerRouteModule {
  loader?: (args: LoaderArgs) => unknown;
  cache?: PageCache;
  /**
   * `false`: a página sai só com HTML e CSS, sem nenhum JS (sem hidratação).
   * Links viram navegação normal do navegador.
   */
  hydrate?: boolean;
  policy?: RoutePolicy;
  metadata?: Metadata;
  generateMetadata?: (args: MetadataArgs, parent: Promise<ResolvedMetadata>) => Metadata | Promise<Metadata>;
  viewport?: Viewport;
  generateViewport?: (args: MetadataArgs) => Viewport | Promise<Viewport>;
  /**
   * SSG: os parâmetros que o `oxact build` pré-renderiza (`[{ slug: "a" }]`).
   * O HTML vai embutido no dist e no executável e entra no ISR já quente.
   */
  generateStaticParams?: () => Params[] | Promise<Params[]>;
  /** `false`: parâmetro fora de `generateStaticParams` responde 404. Padrão: `true`. */
  dynamicParams?: boolean;
  /**
   * `"force-static"`: a página é pré-renderizada no build e fica no cache até
   * um `revalidatePath`/`revalidateTag`. `"force-dynamic"`: nunca (nem no
   * `--static`). Padrão: `"auto"` (estática só com `cache` ou `generateStaticParams`).
   */
  dynamic?: "auto" | "force-static" | "force-dynamic";
  /**
   * PPR (ADR-0017): o shell da página (tudo fora dos `<Suspense>` que leem a
   * requisição) é pré-renderizado uma vez, sem sessão nem headers, e sai do
   * cache do Rust no primeiro byte; só os buracos rodam a cada requisição.
   * O `cache` (se houver) dá o prazo, as tags e a query do shell; sem ele, o
   * shell vale até um `revalidatePath`/`revalidateTag`.
   */
  ppr?: boolean;
}

/**
 * Props de um layout. Com rotas paralelas, cada `@slot` da pasta vira uma
 * prop: `LayoutProps<"modal" | "feed">` tem `modal` e `feed`.
 */
export type LayoutProps<Slots extends string = never> = {
  params: Params;
  children: ReactNode;
} & { [K in Slots]: ReactNode };

export interface ErrorProps {
  error: Error;
  reset: () => void;
}

/** O que um arquivo de rota (page, layout, loading, error, not-found) exporta. */
export interface RouteModule {
  // biome-ignore lint/suspicious/noExplicitAny: cada tipo de arquivo recebe props diferentes
  default?: ComponentType<any>;
  metadata?: Metadata;
  generateMetadata?: (args: MetadataArgs, parent: Promise<ResolvedMetadata>) => Metadata | Promise<Metadata>;
  viewport?: Viewport;
  generateViewport?: (args: MetadataArgs) => Viewport | Promise<Viewport>;
  /** Só em layouts: policy da subárvore. */
  policy?: RoutePolicy;
}

/** Contexto do segundo argumento de um route handler. */
export interface RouteHandlerContext {
  params: Promise<Params>;
}

/** O que um `route.ts` exporta. */
export interface RouteHandlerModule {
  GET?: (request: Request, context: RouteHandlerContext) => Response | Promise<Response>;
  HEAD?: (request: Request, context: RouteHandlerContext) => Response | Promise<Response>;
  POST?: (request: Request, context: RouteHandlerContext) => Response | Promise<Response>;
  PUT?: (request: Request, context: RouteHandlerContext) => Response | Promise<Response>;
  PATCH?: (request: Request, context: RouteHandlerContext) => Response | Promise<Response>;
  DELETE?: (request: Request, context: RouteHandlerContext) => Response | Promise<Response>;
  OPTIONS?: (request: Request, context: RouteHandlerContext) => Response | Promise<Response>;
  /** Corpo máximo em bytes (padrão: 1 MiB). Checado no Rust. */
  bodyLimit?: number;
  /** Rate limit por IP, no Rust. */
  rateLimit?: { max: number; perSeconds: number };
  /** Exige mesma origem nos métodos que mudam estado (POST, PUT, PATCH, DELETE). */
  csrf?: boolean;
  /** Segundos que a resposta pode durar (SSE). Padrão: 30. */
  maxDuration?: number;
  policy?: RoutePolicy;
  /** Arquivos de metadata (sitemap, robots, manifest): segundos em cache. */
  revalidate?: number | false;
  /** `"force-static"` (só GET, sem parâmetros): vira arquivo no `oxact build --static`. */
  dynamic?: "auto" | "force-static" | "force-dynamic";
  /** WebSocket nesta rota (`defineWebSocket` de `@oxact/server/websocket`). */
  WEBSOCKET?: object;
  // biome-ignore lint/suspicious/noExplicitAny: arquivos de metadata exportam uma função default
  default?: (...args: any[]) => unknown;
}

/** Arquivos de um nível de pasta: `app/`, `app/blog/`, `app/blog/[slug]/`… */
export interface Level<M> {
  layout?: M;
  loading?: M;
  error?: M;
  /** Rotas paralelas: `@slot` desta pasta, pelo nome da prop do layout. */
  slots?: Record<string, SlotDef<M>>;
}

/** Uma página dentro de um slot (`@modal/(.)foto/[id]/page.tsx`). */
export interface SlotRouteDef<M> {
  /** A URL que a página casa (absoluta), ex.: `/foto/[id]`. */
  path: string;
  segments: Segment[];
  /** `(.)`, `(..)`, `(...)`: só vale na navegação no cliente. */
  intercept: boolean;
  /** Layouts, loading e error de dentro do slot. */
  levels: Level<M>[];
  page: M;
  files: string[];
  /** Servidor: `page.server.ts` da página do slot. */
  server?: ServerRouteModule;
  /** Cliente: os dados vêm de `/_oxact/data?slot=`. */
  hasLoader?: boolean;
}

/** Um slot (`@modal`) de rotas paralelas. */
export interface SlotDef<M> {
  /** A pasta relativa a `app/` (`galeria/@modal`): identifica o slot. */
  id: string;
  /** Nome da prop no layout. */
  name: string;
  /** `default.tsx`: o slot sem página para a URL. */
  default: M;
  files: string[];
  routes: SlotRouteDef<M>[];
  intercepts: SlotRouteDef<M>[];
}

/** O que um slot mostra numa renderização. */
export interface ResolvedSlot {
  id: string;
  name: string;
  /** `null`: o `default.tsx`. */
  page: RouteModule | null;
  default?: RouteModule;
  levels: Level<RouteModule>[];
  params: Params;
  /** A URL (caminho e query, como no navegador) que o slot mostra; `null` no default. */
  href: string | null;
  intercept: boolean;
  data?: unknown;
}

export interface RouteDef<M> {
  /** Caminho de exibição, ex.: `/blog/[slug]`. */
  path: string;
  segments: Segment[];
  /**
   * `page` (padrão), `route` (route handler) ou `file` (sitemap, robots,
   * manifest). Só o servidor conhece os dois últimos.
   */
  kind?: "page" | "route" | "file";
  /** Servidor: módulo do `route.ts` ou do arquivo de metadata. */
  handler?: RouteHandlerModule;
  /** Do nível raiz até o nível da página. */
  levels: Level<M>[];
  page?: M;
  /** Arquivos da rota relativos à raiz do Vite (para CSS e preload). */
  files: string[];
  /** Servidor: módulo `page.server.ts`. */
  server?: ServerRouteModule;
  /**
   * Cliente: pergunta ao servidor antes de renderizar (loader, metadata
   * gerada, policy, proxy). Os dados vêm de `/_oxact/data`.
   */
  hasLoader?: boolean;
}

/**
 * Tabela gerada pelo plugin a partir de `app/`. No servidor `M` é o módulo já
 * importado; no cliente é uma função que importa sob demanda.
 */
export interface RouteTable<M> {
  routes: RouteDef<M>[];
  rootLayout: M;
  notFound?: M;
  globalError?: M;
  forbidden?: M;
  unauthorized?: M;
  /** Servidor: `app/proxy.ts`. */
  proxy?: ProxyModule;
  /** Cliente: o servidor decide toda navegação (proxy ou regras da config). */
  serverFirst?: boolean;
  /** Arquivos do layout raiz e do not-found. */
  rootFiles: string[];
  /** Arquivos das páginas especiais (CSS e preload só quando aparecem). */
  specialFiles?: { globalError: string[]; forbidden: string[]; unauthorized: string[] };
}

/** O que `app/proxy.ts` exporta. */
export interface ProxyModule {
  default?: (request: Request) => unknown;
  proxy?: (request: Request) => unknown;
  config?: { matcher?: string | string[] };
}

export type ServerModule = RouteModule;
export type ClientModule = () => Promise<RouteModule>;

export interface Match<M> {
  route: RouteDef<M>;
  params: Params;
}

/** Rota com os módulos já carregados, pronta para renderizar. */
export interface ResolvedRoute {
  match: Match<unknown> | null;
  levels: Level<RouteModule>[];
  page: RouteModule | null;
  rootLayout: RouteModule;
  notFound?: RouteModule;
  /** A página pediu notFound() ou nenhuma rota casou. */
  isNotFound: boolean;
  /** Dados do loader da rota. */
  data?: unknown;
  /** 401 ou 403: mostra `unauthorized.tsx` ou `forbidden.tsx`. */
  access?: 401 | 403;
  /**
   * Erro do servidor (500): o `error.tsx` do nível `level` substitui o que
   * ficaria abaixo dele; -1 é o `global-error.tsx`.
   */
  error?: ServerErrorInfo;
  forbidden?: RouteModule;
  unauthorized?: RouteModule;
  globalError?: RouteModule;
  /** Metadata resolvida no servidor (quando a rota tem `generateMetadata`). */
  metadata?: ResolvedMetadata;
  /** Rotas paralelas: o que cada slot mostra, pelo `id` do slot. */
  slots?: Record<string, ResolvedSlot>;
}

export interface ServerErrorInfo {
  level: number;
  /** Em produção, uma mensagem genérica: o texto real fica só no log. */
  message: string;
  /** Identifica o erro no log do servidor. */
  digest?: string;
}
