// Código de servidor do oxact. Executa dentro do V8 embutido, sem APIs do
// Node: o runtime Rust chama o handler registrado aqui a cada requisição.

import {
  accessStatus,
  DefaultGlobalError,
  type FragmentRenderer,
  hasDynamicMetadata,
  isNotFoundError,
  type Level,
  matchRoute,
  NonceContext,
  createPrerenderGate,
  PrerenderContext,
  type PrerenderGate,
  redirectTarget,
  SessionForbiddenContext,
  type ResolvedRoute,
  RouterContext,
  type RouteTable,
  RouteTree,
  setFragmentRenderer,
  type Params,
  type ServerModule,
  type ServerRouteModule,
  SessionContext,
  type SessionView,
  resolveMetadata,
  type ResolvedMetadata,
  type ServerErrorInfo,
  type Match,
  i18nConfig,
  localeOf,
  routerPath,
} from "@oxact/router";
import { actionsManifest, runAction } from "./actions";
import {
  type AssetsData,
  headHtml,
  injectIntoHead,
  inlineStyleElements,
  linkHeader,
  planRoute,
  type RoutePlan,
  routeHydrates,
} from "./assets";
import { createRenderAssets, RenderAssetsContext } from "@oxact/router/render-context";
import { runMetadataFile, runProxy, runRouteHandler, routeManifest } from "./handlers";
import {
  createRequestContext,
  isDraftRequest,
  type RequestContext,
  RequestContextReact,
  runWithRequest,
  trustedRawHeaders,
} from "./headers";
import { resolveServerSlots, runSlotLoader, slotData } from "./slots";
import { cacheFills, cache as dataCache } from "./cache";
import { CACHE_PROFILES, runInCacheScope } from "./use-cache";
import { cacheControl } from "./cache-control";
import type { RscRenderer } from "./rsc-types.ts";
import { assertStaticParams, pageCache, STATIC_REVALIDATE, staticPlan } from "./static";
import { devRoutes } from "./dev-tools";
import { runWebSocketEvent, type WebSocketEvent } from "./websocket";
import { type CronTable, cronList, runCron } from "./cron";
import type { ReactNode } from "react";
import { preinit, preload } from "react-dom";
import { renderToPipeableStream, renderToString, resumeToPipeableStream } from "react-dom/server.bun";

export interface RouteInput {
  url: string;
}

interface RenderInput {
  url: string;
  bootstrapModules: string[];
  /** Sessão já verificada pelo Rust. */
  session: SessionView | null;
  /** Headers da requisição, `nome\nvalor\n...`, já filtrados pelo Rust. */
  headers?: string;
  /** Método HTTP (route handlers). */
  method?: string;
  /** 401/403: a policy da rota negou no Rust; só a página especial renderiza. */
  status?: 401 | 403;
  /** Nonce da CSP desta resposta (gerado pelo Rust); ausente sem CSP. */
  nonce?: string;
  /**
   * `flight`: só o Flight da rota (navegação no modo RSC, ADR-0014).
   * `resume`: só os buracos de uma página com PPR (ADR-0017); o Rust já
   * mandou o shell.
   */
  kind?: "flight" | "resume" | "prerender";
  /** `resume`: o estado adiado do prerender do shell, guardado pelo Rust. */
  ppr?: string;
  /** Formulário enviado sem JS: o estado do `useActionState` (forms.rs). */
  formState?: FormState;
}

/** `[estado, chave, id da action, argumentos ligados]`, como o React espera. */
type FormState = [unknown, string, string, number];

/** Sinal de uma renderização (subconjunto de `AbortSignal`, criado pela ponte). */
interface RenderSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
}

interface Host {
  /** Sinal abortado quando o cliente desconecta ou o tempo esgota. */
  begin(id: number): RenderSignal;
  /** Status e headers; só antes do primeiro pedaço. */
  head(id: number, status: number, headers?: [string, string][]): void;
  /** Como `head`, para route handlers: qualquer header seguro e cookies controlados. */
  respond(id: number, status: number, headers: [string, string][], cookies: string): void;
  /** `false` quando o cliente desconectou; pode esperar (backpressure). */
  chunk(id: number, data: Uint8Array | string): boolean | Promise<boolean>;
  /** Resposta JSON de um invoke. */
  reply(id: number, value: unknown): void;
  end(id: number, error?: string): void;
}

/** Só existe em `oxact dev`: consulta o Vite. */
interface DevHooks {
  css(files: string[]): Promise<string[]>;
}

declare global {
  // eslint-disable-next-line no-var
  var __oxact_host: Host;
  // eslint-disable-next-line no-var
  var __oxact_handler: (id: number, input: RenderInput, body?: Uint8Array) => void;
  // eslint-disable-next-line no-var
  var __oxact_dev: DevHooks | undefined;
  // eslint-disable-next-line no-var
  var __oxact_invoke_handler: (id: number, name: string, payload: unknown) => Promise<void>;
}

/** Corpo da resposta: HTML do React já com o shell pronto. */
interface Body {
  /** Envia o corpo; chama `done` no fim ou `fail` num erro. */
  pipe(host: Host, id: number, done: () => void, fail: (error: unknown) => void): void;
  cancel(reason?: unknown): void;
}

interface Rendered {
  body: Body;
  /** PPR: o shell e o que o Rust guarda com ele (só no prerender). */
  shell?: { html: string; state: string | null; directive: string; reasons: string[] };
  status: number;
  headers?: [string, string][];
  /** Resposta de route handler: headers livres (validados no Rust) e cookies. */
  cookies?: string;
  response?: boolean;
}

type Render = (input: RenderInput, signal: RenderSignal, body?: Uint8Array) => Promise<Rendered>;

const EMPTY_BODY: Body = { pipe: (_host, _id, done) => done(), cancel() {} };

interface HtmlOptions {
  signal: RenderSignal;
  bootstrapModules?: string[];
  bootstrapScriptContent?: string;
  /** Vai para os scripts que o React gera (bootstrap, hidratação, Suspense). */
  nonce?: string;
  formState?: FormState;
  onError?: (error: unknown) => void;
}

/**
 * SSR com a build de strings do React (`react-dom/server.bun`, ADR-0011): o
 * React monta o HTML como texto e chama `write(string)`; a cada `flush` o texto
 * acumulado vai numa chamada só para o Rust, que o recebe já em UTF-8. Sem
 * `Uint8Array`, `TextEncoder` nem `AsyncLocalStorage` por requisição.
 *
 * Resolve quando o shell está pronto; rejeita se o shell falhar.
 */
function renderHtml(tree: ReactNode, options: HtmlOptions): Promise<Body> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    const { pipe, abort } = renderToPipeableStream(tree, {
      bootstrapModules: options.bootstrapModules,
      bootstrapScriptContent: options.bootstrapScriptContent,
      nonce: options.nonce,
      // Montado pelo Rust no formato do React (sem o Flight): ver forms.rs.
      formState: (options.formState ?? null) as never,
      onError: options.onError,
      onShellReady() {
        resolve({
          pipe: (host, id, done, fail) => pipe(new HostDestination(host, id, done, fail) as never),
          cancel: (reason) => abort(reason),
        });
      },
      onShellError: reject,
    });
    if (signal.aborted) abort(signal.reason);
    else signal.addEventListener("abort", () => abort(signal.reason), { once: true });
  });
}

type Listener = (...args: unknown[]) => void;

/**
 * Destino no formato de um Writable do Node, como o React espera. O texto
 * fica num buffer até o `flush` (o React chama ao fim de cada rodada de
 * escrita). Com o cliente lento, os envios esperam em ordem (backpressure no
 * Rust); `close` avisa o React quando o cliente vai embora. Uma classe, não
 * closures: é criado a cada requisição.
 */
class HostDestination {
  #host: Host;
  #id: number;
  #done: () => void;
  #fail: (error: unknown) => void;
  #listeners: Map<string, Listener[]> | null = null;
  /** Envios esperando espaço no buffer, em cadeia. */
  #pending: Promise<boolean> | null = null;
  #open = true;
  #ended = false;
  #finished = false;
  #text = "";

  constructor(host: Host, id: number, done: () => void, fail: (error: unknown) => void) {
    this.#host = host;
    this.#id = id;
    this.#done = done;
    this.#fail = fail;
  }

  write(data: string | Uint8Array): boolean {
    if (!this.#open) return false;
    if (typeof data === "string") {
      this.#text += data;
      return true;
    }
    // Bytes (raro nesta build): mantém a ordem com o texto acumulado.
    this.flush();
    this.#send(data.slice());
    return this.#open && !this.#pending;
  }

  flush(): void {
    if (this.#text.length === 0) return;
    const chunk = this.#text;
    this.#text = "";
    this.#send(chunk);
  }

  end(): void {
    this.flush();
    this.#ended = true;
    this.#finish();
  }

  destroy(error?: unknown): void {
    this.#open = false;
    this.#settle(error ?? new Error("render destruído"));
  }

  on(event: string, listener: Listener): this {
    const listeners = (this.#listeners ??= new Map());
    const list = listeners.get(event);
    if (list) list.push(listener);
    else listeners.set(event, [listener]);
    return this;
  }

  #emit(event: string): void {
    for (const listener of this.#listeners?.get(event) ?? []) listener();
  }

  #send(data: string | Uint8Array): void {
    if (!this.#open) return;
    const host = this.#host;
    const id = this.#id;
    if (this.#pending) {
      this.#watch(this.#pending.then((ok) => ok && host.chunk(id, data)));
      return;
    }
    const sent = host.chunk(id, data);
    if (sent === true) return;
    if (sent === false) {
      this.#open = false;
      queueMicrotask(() => this.#emit("close"));
      return;
    }
    this.#watch(sent);
  }

  #watch(link: Promise<boolean>): void {
    this.#pending = link;
    link.then(
      (ok) => {
        if (this.#pending !== link) return; // um envio mais novo será observado
        this.#pending = null;
        if (ok) {
          this.#emit("drain");
        } else {
          this.#open = false;
          this.#emit("close");
        }
        this.#finish();
      },
      (error: unknown) => {
        this.#open = false;
        this.#settle(error);
      },
    );
  }

  #finish(): void {
    if (this.#ended && !this.#pending) this.#settle(null);
  }

  #settle(error: unknown): void {
    if (this.#finished) return;
    this.#finished = true;
    if (error === null) this.#done();
    else this.#fail(error);
  }
}

/** Chamadas nomeadas do Rust que devolvem JSON. */
const invokeHandlers = new Map<string, (payload: unknown) => Promise<unknown> | unknown>([
  ["oxact:actions", () => actionsManifest()],
  ["oxact:action", (payload) => runAction(payload as Parameters<typeof runAction>[0])],
]);

async function invoke(name: string, payload: unknown): Promise<unknown> {
  const handler = invokeHandlers.get(name);
  if (!handler) throw new Error(`invoke desconhecido: ${name}`);
  return handler(payload);
}

/** O que vai para a página e para a hidratação: só JSON (Date vira string). */
function toJson(value: unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

async function runLoader(
  route: { server?: ServerRouteModule },
  params: Params,
  url: URL,
  session: SessionView | null,
  context: RequestContext,
): Promise<unknown> {
  const loader = route.server?.loader;
  if (!loader) return undefined;
  return toJson(await runWithRequest(context, () => loader({ params, searchParams: url.searchParams, url, session })));
}

/**
 * Metadata da rota quando ela depende da requisição (`generateMetadata`) ou
 * vem do `page.server.ts` (que o navegador não tem): vai junto na hidratação.
 */
async function routeMetadata(
  match: Match<ServerModule>,
  searchParams: URLSearchParams,
  data: unknown,
  context: RequestContext,
): Promise<ResolvedMetadata | undefined> {
  const route = match.route;
  const chain = [...route.levels.map((level) => level.layout), route.page, route.server];
  const server = route.server;
  if (!hasDynamicMetadata(chain) && !server?.metadata && !server?.viewport) return undefined;
  return runWithRequest(context, () => resolveMetadata(chain, { params: match.params, searchParams, data }));
}

/** Caminhos que dispensam a normalização do `URL` (sem `%`, `.` em segmento, `\\`). */
const SIMPLE_PATH = /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9_.~-]*\/?)*$/;

/**
 * A URL da requisição sem criar um `URL` (que custa uma op) quando o caminho é
 * simples; o objeto `URL` só nasce se alguém o pedir (ex.: um loader).
 */
function requestUrl(raw: string): { pathname: string; search: string; url(): URL; searchParams(): URLSearchParams } {
  const query = raw.indexOf("?");
  const path = query < 0 ? raw : raw.slice(0, query);
  let parsed: URL | undefined;
  const url = () => (parsed ??= new URL(raw, "http://localhost"));
  if (!SIMPLE_PATH.test(path)) {
    const full = url();
    return { pathname: full.pathname, search: full.search, url, searchParams: () => full.searchParams };
  }
  const search = query < 0 || query === raw.length - 1 ? "" : raw.slice(query);
  let params: URLSearchParams | undefined;
  return {
    pathname: path,
    search,
    url,
    searchParams: () => (params ??= parsed ? parsed.searchParams : new URLSearchParams(search)),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/**
 * i18n: o locale da URL para o `getLocale()`. O Rust o põe em toda requisição
 * HTTP; o pré-render do build (SSG) chama o handler sem headers.
 */
function withLocale(input: RenderInput): void {
  const config = i18nConfig();
  if (!config || input.headers?.includes("x-oxact-locale\n")) return;
  const query = input.url.indexOf("?");
  const locale = localeOf(query < 0 ? input.url : input.url.slice(0, query), config) ?? config.defaultLocale;
  input.headers = `${input.headers ? `${input.headers}\n` : ""}x-oxact-locale\n${locale}`;
}

function register(render: Render) {
  const host = globalThis.__oxact_host;
  globalThis.__oxact_invoke_handler = async (id, name, payload) => {
    try {
      host.reply(id, await invoke(name, payload));
      host.end(id);
    } catch (error) {
      host.end(id, errorText(error));
    }
  };
  // Callbacks em vez de uma corrente de `await`: menos promises e microtasks
  // por requisição. Um `end` repetido (erro depois do fim) é ignorado pelo Rust.
  globalThis.__oxact_handler = (id, input, body) => {
    withLocale(input);
    const signal = host.begin(id);
    const done = () => host.end(id);
    const fail = (error: unknown) => host.end(id, errorText(error));
    render(input, signal, body).then((rendered) => {
      try {
        if (rendered.response) host.respond(id, rendered.status, rendered.headers ?? [], rendered.cookies ?? "");
        else host.head(id, rendered.status, rendered.headers);
        rendered.body.pipe(host, id, done, fail);
      } catch (error) {
        fail(error);
      }
    }, fail);
  };
}

/** API de baixo nível: renderiza qualquer árvore React por requisição. */
export function defineServer(render: (input: RouteInput) => ReactNode): void {
  register(async (input, signal) => ({
    status: 200,
    body: await renderHtml(render({ url: input.url }), {
      bootstrapModules: input.bootstrapModules,
      nonce: input.nonce,
      signal,
      onError(error) {
        if (!signal.aborted) console.error(error);
      },
    }),
  }));
}

// ---------------------------------------------------------------------------
// Aplicação com rotas em app/
// ---------------------------------------------------------------------------

interface ManifestChunk {
  file: string;
  css?: string[];
  imports?: string[];
  isEntry?: boolean;
}
type ClientManifest = Record<string, ManifestChunk>;

interface Assets {
  css: string[];
  modules: string[];
  /** `modulePreloads(modules)`, calculado junto com os assets da rota. */
  preloads?: ReactNode;
  /** CSS inline ou em link, fontes e header `Link` da rota (Fase 12). */
  plan?: RoutePlan;
}

/**
 * `<link rel="modulepreload">` dos módulos da rota, criados uma vez e
 * reaproveitados (elementos do React são imutáveis). Como elementos, o React
 * só os leva para o `<head>`; via `preloadModule` cada requisição passava pela
 * contabilidade de recursos do React (~0,8 µs por módulo). Mesmo HTML.
 */
function modulePreloads(modules: string[]): ReactNode {
  return modules.length === 0
    ? null
    : modules.map((href) => <link key={href} rel="modulepreload" href={href} />);
}

function collectAssets(manifest: ClientManifest, files: string[]): Assets & { entry: string; bootstrap: string[] } {
  const css = new Set<string>();
  const modules = new Set<string>();
  const seen = new Set<string>();
  const visit = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    modules.add(`/${chunk.file}`);
    for (const file of chunk.css ?? []) css.add(`/${file}`);
    for (const imported of chunk.imports ?? []) visit(imported);
  };
  const entryKey = Object.keys(manifest).find((key) => manifest[key].isEntry);
  if (!entryKey) throw new Error("manifest do cliente sem entry");
  visit(entryKey);
  for (const file of files) visit(file);
  const entry = `/${manifest[entryKey].file}`;
  modules.delete(entry);
  const list = [...modules];
  return { css: [...css], modules: list, preloads: modulePreloads(list), entry, bootstrap: [entry] };
}

/** Pede ao React para colocar CSS e preloads no `<head>`. */
function AssetHints({ assets, children }: { assets: Assets; children: ReactNode }) {
  for (const href of assets.plan?.linkCss ?? assets.css) preinit(href, { as: "style", precedence: "default" });
  for (const href of assets.plan?.fonts ?? []) preload(href, { as: "font", type: "font/woff2", crossOrigin: "anonymous" });
  // Devolve só os filhos: a árvore fica com a mesma forma da do navegador
  // (um irmão a mais mudaria os ids do `useId` na hidratação).
  return children;
}

function resolveRoute(
  table: RouteTable<ServerModule>,
  pathname: string,
  forceNotFound: boolean,
  found?: Match<ServerModule> | null,
): ResolvedRoute {
  const match = forceNotFound ? null : found === undefined ? matchRoute(table.routes, pathname) : found;
  const special = { forbidden: table.forbidden, unauthorized: table.unauthorized, globalError: table.globalError };
  if (!match || (match.route.kind ?? "page") !== "page") {
    return {
      match: null,
      levels: [],
      page: null,
      rootLayout: table.rootLayout,
      notFound: table.notFound,
      isNotFound: true,
      ...special,
    };
  }
  return {
    match,
    levels: match.route.levels as Level<ServerModule>[],
    page: match.route.page ?? null,
    rootLayout: table.rootLayout,
    notFound: table.notFound,
    isNotFound: false,
    ...special,
  };
}

interface HostCache {
  get(key: string): string | null;
  set(key: string, json: string, ttlSecs: number, tags: string[]): void;
}

/**
 * Fragmentos de `<Cached>`: HTML guardado no cache compartilhado (Rust). O
 * trecho é renderizado à parte, sem a sessão: conteúdo de usuário não entra.
 * Em dev nada é guardado, para o HMR sempre mostrar o código novo.
 */
function fragmentRenderer(production: boolean): FragmentRenderer {
  return {
    production,
    html(id, children, { ttl, tags }, router) {
      const render = () =>
        renderToString(<RouterContext.Provider value={router}>{children}</RouterContext.Provider>);
      // Draft mode: o preview nunca lê nem grava o cache compartilhado.
      if (!production || isDraftRequest()) return render();
      const cache = (globalThis as unknown as { __oxact_host: { cache: HostCache } }).__oxact_host.cache;
      const key = `rr:fragment:${id}`;
      const hit = cache.get(key);
      if (hit !== null) return JSON.parse(hit) as string;
      const html = render();
      cache.set(key, JSON.stringify(html), Math.max(1, ttl), tags);
      return html;
    },
    // Componente "use cache": sem requisição nem sessão; prazo e tags vêm de
    // cacheLife/cacheTag durante o render (em dev também, para o erro aparecer).
    scoped(key, element, router, what) {
      const render = () => {
        const scope = { ...CACHE_PROFILES.default, tags: [] as string[] };
        const html = runInCacheScope(what, scope, () =>
          renderToString(
            <SessionForbiddenContext.Provider value={what}>
              <RouterContext.Provider value={router}>{element}</RouterContext.Provider>
            </SessionForbiddenContext.Provider>,
          ),
        );
        return { html, scope };
      };
      // Draft mode: o preview nunca lê nem grava o cache compartilhado.
      if (!production || isDraftRequest()) return render().html;
      const locale = /(?:^|\n)x-oxact-locale\n([^\n]*)/.exec(trustedRawHeaders())?.[1] ?? "";
      const cacheKey = `rr:use-cache:fragment:${locale}:${key}`;
      const hit = dataCache.get<string>(cacheKey);
      if (hit !== undefined) return hit;
      const { html, scope } = render();
      dataCache.set(cacheKey, html, { ttl: Math.max(1, scope.revalidate), tags: scope.tags });
      return html;
    },
  };
}

// ---------------------------------------------------------------------------
// PPR (ADR-0017): o shell sai do cache do Rust; aqui, o prerender dele e o
// `resume` dos buracos.
// ---------------------------------------------------------------------------

/** O resultado do `prerender` de `react-dom/static`, exposto pelo patch do build. */
type PrerenderFn = (
  children: ReactNode,
  options: {
    signal: AbortSignal;
    bootstrapModules?: string[];
    bootstrapScriptContent?: string;
    nonce?: string;
    onError?: (error: unknown) => void;
  },
) => Promise<{ prelude: ReadableStream<Uint8Array>; postponed: unknown }>;

const PRERENDER = Symbol.for("oxact.prerender");

function prerenderFn(): PrerenderFn {
  const fn = (globalThis as { [PRERENDER]?: PrerenderFn })[PRERENDER];
  if (!fn) throw new Error("PPR: o react-dom/server.bun deste build não expõe o prerender (rode o build de novo)");
  return fn;
}

/** Fim do prerender: o que ainda espera vira buraco. Não é um erro do app. */
const SHELL_DONE = new Error("oxact: fim do prerender do shell");

/** Passadas extras quando o shell começou cálculos de cache (ver `prerenderShell`). */
const MAX_PRERENDER_PASSES = 3;

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Prerender do shell. O React renderiza até uma volta do event loop: o que
 * resolve só com microtasks (dado já em cache, `<Cached>`, `"use cache"` com
 * HIT) entra no shell; o que espera I/O ou a requisição (o portão do
 * `PrerenderContext`) é adiado e vira buraco. Se a passada começou cálculos de
 * cache (`cache.wrap`, `"use cache"`), espera por eles e renderiza de novo:
 * na passada seguinte o dado já vem do cache e entra no shell.
 */
async function prerenderShell(
  tree: ReactNode,
  options: { bootstrapModules?: string[]; bootstrapScriptContent?: string; nonce?: string; onError(error: unknown): void },
): Promise<{ html: string; postponed: unknown }> {
  const prerender = prerenderFn();
  const host = globalThis.__oxact_host as unknown as { setImmediate(fn: () => void): void };
  for (let pass = 1; ; pass++) {
    const before = cacheFills().started;
    const controller = new AbortController();
    const result = prerender(tree, {
      signal: controller.signal,
      bootstrapModules: options.bootstrapModules,
      bootstrapScriptContent: options.bootstrapScriptContent,
      nonce: options.nonce,
      onError(error) {
        if (error !== SHELL_DONE) options.onError(error);
      },
    });
    host.setImmediate(() => controller.abort(SHELL_DONE));
    const { prelude, postponed } = await result;
    const html = await readText(prelude);
    const fills = cacheFills();
    if (fills.started === before || pass >= MAX_PRERENDER_PASSES) return { html, postponed };
    // Espera os cálculos (com teto) e tenta de novo, com eles no cache.
    await Promise.race([Promise.allSettled(fills.pending), new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
}

/** O que o Rust guarda junto do shell e devolve no `resume`. */
interface PprState {
  /** O estado adiado do React. */
  p: unknown;
  /** Dados do loader e metadata do prerender (a árvore do resume é a mesma). */
  d: unknown;
  m?: ResolvedMetadata;
  /** Dados dos loaders dos slots (rotas paralelas). */
  s?: Record<string, unknown>;
}

/** Diretiva interna para o Rust: `ppr;revalidate;tags;query`. */
function pprDirective(server: ServerRouteModule | undefined): string {
  const cache = server?.cache;
  const revalidate = cache ? Math.max(0, Number(cache.revalidate) || 0) : STATIC_REVALIDATE;
  const list = (values: string[] | undefined) => (values ?? []).filter((v) => !/[;,]/.test(v)).join(",");
  return `ppr;${revalidate};${list(cache?.tags)};${list(cache?.query)}`;
}

/** Sinal de uma renderização que ninguém cancela (prerender do shell). */
const NEVER_ABORTED: RenderSignal = { aborted: false, reason: undefined, addEventListener() {} };

/** JSON só com ASCII (o resto vira `\uXXXX`): o Rust guarda o texto como veio. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Serializa para dentro de `<script>` sem permitir fechar a tag. */
function inlineJson(value: unknown): string {
  const json = JSON.stringify(value);
  return /[<\u2028\u2029]/.test(json)
    ? json.replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, "")
    : json;
}

/**
 * Script de hidratação. Com status 200, sem sessão e sem dados, o navegador já
 * assume esses valores: o script nem sai (o React deixa de escapá-lo e de
 * montá-lo a cada requisição).
 */
function bootstrapScript(
  status: number,
  session: SessionView | null,
  data: unknown,
  extra?: { metadata?: ResolvedMetadata; error?: ServerErrorInfo; formState?: FormState; slots?: Record<string, unknown>; ppr?: boolean },
): string | undefined {
  if (status === 200 && session === null && data === null && !extra?.metadata && !extra?.formState && !extra?.slots && !extra?.ppr) {
    return undefined;
  }
  return `self.__oxact=${inlineJson({ status, session, data, ...extra })}`;
}

/** No servidor a navegação não existe: a API do router não faz nada. */
const SERVER_ROUTER_API = Object.freeze({
  push() {},
  replace() {},
  back() {},
  prefetch() {},
  refresh() {},
});

/** Último recurso: nem o `error.tsx` nem o `global-error.tsx` renderizaram. */
function ErrorDocument() {
  return <DefaultGlobalError />;
}

/** Identificador curto de um erro: aparece no log e na página de erro. */
function errorDigest(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ServerAppOptions {
  routes: RouteTable<ServerModule>;
  /** Manifest do build do cliente; `null` em dev. */
  manifest: ClientManifest | null;
  /** Relatório de assets do build (hidratação, CSS inline, fontes); `null` em dev. */
  assets?: AssetsData | null;
  /**
   * React Server Components (ADR-0014): layouts e páginas viram Flight no
   * grafo rsc; aqui fica o resto (loader, metadata, status, ISR, erros).
   */
  rsc?: RscRenderer;
  /** Tarefas de `app/cron/` (Fase 15). */
  cron?: CronTable;
}

/** Digest de um erro que o grafo rsc já registrou (o mesmo no log e no navegador). */
function flightDigest(error: unknown): string | null {
  const digest = (error as { digest?: unknown } | null)?.digest;
  return typeof digest === "string" && /^[0-9a-f]{12}$/.test(digest) ? digest : null;
}

/** Chamado pelo entry de servidor gerado pelo plugin. */
export function createServerApp({ routes, manifest, assets: assetsData = null, rsc, cron = {} }: ServerAppOptions): void {
  // PPR no modo RSC: ainda não existe. O build falha com esta mensagem (no
  // plano do SSG, abaixo); em dev, ela aparece no log e a rota segue sem PPR.
  // Um erro aqui, na avaliação do bundle, derrubaria o snapshot sem mensagem.
  const pprInRsc = rsc ? routes.routes.filter((route) => route.server?.ppr).map((route) => route.path) : [];
  const pprInRscError =
    pprInRsc.length > 0
      ? `PPR (\`export const ppr\`) ainda não funciona no modo RSC: ${pprInRsc.join(", ")}. ` +
        "Use <Cached>, \"use cache\" ou ISR nessas rotas, ou desligue o RSC (ADR-0017)"
      : null;
  if (pprInRscError && !manifest) console.error(pprInRscError);
  setFragmentRenderer(fragmentRenderer(Boolean(manifest)));
  // Rotas, métodos, limites e policies para as checagens do Rust.
  invokeHandlers.set("oxact:manifest", () => routeManifest(routes));
  // MCP do `oxact dev` (`list_routes`).
  invokeHandlers.set("oxact:dev-routes", () => devRoutes(routes));
  // SSG: o que o `oxact build` pré-renderiza (ou exporta, com --static).
  invokeHandlers.set("oxact:static-paths", async (payload) => {
    if (pprInRscError) throw new Error(pprInRscError);
    return {
      ...(await staticPlan(routes, Boolean((payload as { export?: boolean } | null)?.export))),
      // Modo RSC (ADR-0014): o build pré-renderiza também o Flight de cada página.
      rsc: Boolean(rsc),
    };
  });
  invokeHandlers.set("oxact:proxy", (payload) => {
    if (!routes.proxy) return { action: "next", headers: [], requestHeaders: null, cookies: [] };
    return runProxy(routes.proxy, payload as { url: string; method?: string; headers?: string });
  });
  // Tarefas de `app/cron/`: o agendador é do Rust.
  invokeHandlers.set("oxact:cron-list", () => cronList(cron));
  invokeHandlers.set("oxact:cron", (payload) => runCron(cron, payload as { name: string; scheduledAt: number }));
  // Eventos de WebSocket (`export const WEBSOCKET` num route.ts).
  invokeHandlers.set("oxact:ws", (payload) => runWebSocketEvent(routes, payload as WebSocketEvent));
  // Dados da rota para a navegação no cliente (GET /_oxact/data).
  invokeHandlers.set("oxact:loader", async (payload) => {
    const { url: href, session, headers, slot } = payload as {
      url: string;
      session: SessionView | null;
      headers?: string;
      /** Rotas paralelas: os dados de um slot (o id dele), não os da rota. */
      slot?: string | null;
    };
    const url = new URL(href, "http://localhost");
    const context = createRequestContext(headers, false);
    if (slot) {
      try {
        return await runSlotLoader(routes, slot, url, (route, params) => runLoader(route, params, url, session, context));
      } catch (error) {
        const redirect = redirectTarget(error);
        if (redirect) return { status: redirect.status, redirect: redirect.url };
        if (isNotFoundError(error)) return { status: 404 };
        const access = accessStatus(error);
        if (access) return { status: access };
        console.error(error);
        return { status: 500 };
      }
    }
    const match = matchRoute(routes.routes, url.pathname);
    if (!match || (match.route.kind ?? "page") !== "page") return { status: 404 };
    try {
      await assertStaticParams(match.route, match.params);
      const data = (await runLoader(match.route, match.params, url, session, context)) ?? null;
      const metadata = await routeMetadata(match, url.searchParams, data, context);
      return metadata ? { status: 200, data, metadata } : { status: 200, data };
    } catch (error) {
      const redirect = redirectTarget(error);
      if (redirect) return { status: redirect.status, redirect: redirect.url };
      if (isNotFoundError(error)) return { status: 404 };
      const access = accessStatus(error);
      if (access) return { status: access };
      console.error(error);
      return { status: 500 };
    }
  });

  // Os assets de cada rota não mudam: calcula uma vez por rota (`null` é a
  // página de não encontrado, só com os arquivos da raiz).
  const assetCache = new Map<object | null, Assets & { entry: string; bootstrap: string[] }>();
  const assetsFor = (route: { files?: string[] } | null) => {
    let collected = assetCache.get(route);
    if (!collected && manifest) {
      collected = collectAssets(manifest, [...routes.rootFiles, ...(route?.files ?? [])]);
      collected.plan = planRoute(assetsData, collected.css);
      assetCache.set(route, collected);
    }
    return collected;
  };
  // Páginas especiais: objetos fixos, para o cache de assets acima.
  const specialAssets = {
    401: { files: routes.specialFiles?.unauthorized ?? [] },
    403: { files: routes.specialFiles?.forbidden ?? [] },
    global: { files: routes.specialFiles?.globalError ?? [] },
  };

  const handle: Render = async (input, signal, requestBody) => {
    const url = requestUrl(input.url);
    const flight = input.kind === "flight";
    // PPR (ADR-0017): o shell sem requisição, ou só os buracos.
    const phase = input.kind === "prerender" || input.kind === "resume" ? input.kind : null;
    let pprState: PprState | undefined;
    if (phase === "resume") {
      if (!input.ppr) throw new Error("resume sem o estado do shell");
      pprState = JSON.parse(input.ppr) as PprState;
    }
    if (flight && !rsc) return { status: 404, headers: [["cache-control", "no-store"]], body: EMPTY_BODY };
    let found = matchRoute(routes.routes, url.pathname);
    const kind = found?.route.kind ?? "page";
    // Navegação por Flight só existe para páginas (o Rust já manda o resto
    // para a navegação de verdade).
    if (flight && found && kind !== "page") found = null;
    else if (found && kind !== "page") {
      const result =
        kind === "route"
          ? await runRouteHandler(found, input, requestBody, signal)
          : await runMetadataFile(found.route, input, Boolean(manifest));
      return { ...result, response: true };
    }
    // headers()/cookies()/connection() desta requisição. No prerender do
    // shell não há requisição: quem os lê vira buraco (ou erro, no loader).
    // (No prerender, só os headers que o Rust garante: o locale da URL.)
    const context = createRequestContext(input.headers, false);
    if (phase === "prerender") context.prerender = createPrerenderGate();
    // Erros que o React já registrou, para não registrar de novo no fallback.
    let reported: WeakSet<object> | undefined;

    /** `null`: a rota; 404/401/403: a página especial; `error`: o error.tsx de um nível. */
    async function renderRoute(mode: null | 404 | 401 | 403 | { error: ServerErrorInfo }) {
      const special = typeof mode === "number" ? mode : null;
      const failure = mode !== null && typeof mode === "object" ? mode.error : undefined;
      const resolved = resolveRoute(routes, url.pathname, special !== null, found);
      if (special === 401 || special === 403) resolved.access = special;
      if (failure) resolved.error = failure;
      const status = failure ? 500 : (special ?? (resolved.isNotFound ? 404 : 200));
      // O shell nunca vê a sessão, mesmo que o Rust mandasse uma.
      const session = phase === "prerender" ? null : (input.session ?? null);
      const pprRoute = !rsc && !special && !failure && Boolean(resolved.match?.route.server?.ppr);
      if (phase && !pprRoute) throw new Error(`PPR: ${url.pathname} não é uma rota com \`ppr\``);
      if (phase === "resume" && pprState) {
        // A árvore do resume é a do prerender: os mesmos dados do loader.
        resolved.data = pprState.d as typeof resolved.data;
        resolved.metadata = pprState.m;
        // Slots: os mesmos escolhidos no prerender, com os dados de lá.
        await resolveServerSlots(resolved, url.pathname + url.search, async () => undefined);
        for (const [id, data] of Object.entries(pprState.s ?? {})) {
          const slot = resolved.slots?.[id];
          if (slot) slot.data = data;
        }
      } else if (!special && !failure && resolved.match) {
        // `dynamicParams = false`: parâmetro fora da lista é 404.
        await assertStaticParams((resolved.match as Match<ServerModule>).route, resolved.match.params);
        // notFound()/redirect() no loader seguem o mesmo caminho da página.
        if (resolved.match.route.server?.loader) {
          resolved.data = await runLoader(resolved.match.route, resolved.match.params, url.url(), session, context);
        }
        const match = resolved.match as Match<ServerModule>;
        resolved.metadata = await routeMetadata(match, url.searchParams(), resolved.data, context);
        // Rotas paralelas: cada slot com a página que casa a URL (ou o default).
        await resolveServerSlots(resolved, url.pathname + url.search, (route, params) =>
          runLoader(route, params, url.url(), session, context),
        );
      }
      let assets: Assets;
      let bootstrapModules: string[];
      const assetRoute =
        special === 401 || special === 403
          ? specialAssets[special]
          : failure && failure.level < 0
            ? specialAssets.global
            : (resolved.match?.route ?? null);
      const collected = assetsFor(assetRoute);
      if (collected) {
        assets = collected;
        bootstrapModules = collected.bootstrap;
      } else {
        const files = [...routes.rootFiles, ...(assetRoute?.files ?? [])];
        assets = { css: (await globalThis.__oxact_dev?.css(files)) ?? [], modules: [] };
        bootstrapModules = input.bootstrapModules;
      }
      // Página só de HTML: CSS fica, todo JS sai (em dev o HMR continua). Sem
      // `hydrate` explícito, vale a detecção do build (página sem interação).
      const page = resolved.match?.route.files.at(-1) ?? "";
      // Modo RSC: quem decide é o próprio Flight (página sem Client Component
      // não leva JS) ou o `hydrate` explícito.
      if (rsc) return renderRsc(rsc, resolved, status, session, assets, bootstrapModules, resolved.match?.route.server?.hydrate);
      // Páginas de erro e de acesso negado (401/403) não passam pela detecção:
      // hidratam, como antes (o `reset` do error.tsx precisa do cliente).
      const explicit = resolved.match?.route.server?.hydrate;
      const hydrate =
        !manifest ||
        (failure !== undefined || special === 401 || special === 403
          ? explicit !== false
          : routeHydrates(assetsData, page, explicit));
      if (!hydrate) {
        assets = { css: assets.css, modules: [], plan: assets.plan };
        bootstrapModules = [];
      }
      const render = createRenderAssets(input.nonce);

      const router = {
        api: SERVER_ROUTER_API,
        // i18n: o caminho do router (sem o prefixo do locale padrão), igual ao do navegador.
        state: { pathname: routerPath(url.pathname), search: url.search, params: resolved.match?.params ?? {} },
      };
      const inlineStyles = assets.plan ? inlineStyleElements(assets.plan, input.nonce) : null;
      let tree = (
        <SessionContext.Provider value={session}>
          <RouterContext.Provider value={router}>
            <RequestContextReact.Provider value={context}>
              <RenderAssetsContext.Provider value={render}>
              <AssetHints assets={assets}>
                <RouteTree
                  resolved={resolved}
                  pathname={url.pathname}
                  searchParams={url.searchParams()}
                  server
                  head={
                    inlineStyles ? (
                      <>
                        {assets.preloads}
                        {inlineStyles}
                      </>
                    ) : (
                      assets.preloads
                    )
                  }
                />
              </AssetHints>
              </RenderAssetsContext.Provider>
            </RequestContextReact.Provider>
          </RouterContext.Provider>
        </SessionContext.Provider>
      );
      // PPR: a mesma forma de árvore no prerender e no resume (o portão só
      // existe no prerender).
      if (phase) tree = <PrerenderContext.Provider value={context.prerender ?? null}>{tree}</PrerenderContext.Provider>;
      // `useNonce()` para os scripts próprios do app. Um provider de um filho
      // só não muda a forma da árvore (nem os ids do `useId`).
      if (input.nonce) tree = <NonceContext.Provider value={input.nonce}>{tree}</NonceContext.Provider>;
      // notFound()/redirect() dentro de um Suspense (ex.: loading.tsx) não
      // derrubam o shell. Se o sinal chegar antes do status sair, ainda dá
      // para responder 404 ou redirecionar em vez de 200.
      let routeSignal: unknown = null;
      const extra = { metadata: resolved.metadata, error: failure, formState: input.formState, slots: slotData(resolved) };
      // PPR: o shell (prerender, sem requisição) ou só os buracos (resume).
      if (phase === "prerender") {
        const { html, postponed } = await prerenderShell(tree, {
          bootstrapModules,
          bootstrapScriptContent: hydrate
            ? bootstrapScript(status, null, resolved.data ?? null, { ...extra, ppr: true })
            : undefined,
          nonce: input.nonce,
          onError(error) {
            if (typeof error === "object" && error) (reported ??= new WeakSet()).add(error);
            console.error(error);
          },
        });
        return shellResult(html, postponed, resolved, status, assets, render, hydrate);
      }
      if (phase === "resume") {
        return { body: resumeBody(tree, pprState as PprState, session), status, headers: [] as [string, string][] };
      }
      const body = await renderHtml(tree, {
        bootstrapModules,
        bootstrapScriptContent: hydrate ? bootstrapScript(status, session, resolved.data ?? null, extra) : undefined,
        nonce: input.nonce,
        formState: input.formState,
        signal,
        onError(error) {
          if (isNotFoundError(error) || redirectTarget(error) || accessStatus(error)) {
            routeSignal ??= error;
          } else if (!signal.aborted && !failure) {
            if (typeof error === "object" && error) (reported ??= new WeakSet()).add(error);
            console.error(error);
          }
        },
      });
      if (routeSignal && special === null && !failure) {
        body.cancel(routeSignal);
        throw routeSignal;
      }
      // HTML com sessão é de um usuário só: nenhum cache compartilhado guarda.
      const headers: [string, string][] = [["vary", "cookie"]];
      // Preload do CSS, das fontes e da imagem `priority` (vira 103 na CDN).
      const link = assets.plan ? linkHeader(assets.plan, render.preloads) : "";
      if (link) headers.push(["link", link]);
      // <Script> e Speculation Rules entram no <head>, fora da árvore do React.
      const extraHead = headHtml(render, { hydrate, speculation: assetsData?.speculation ?? false });
      const piped: Body = extraHead
        ? { pipe: (host, id, done, fail) => body.pipe(injectIntoHead(host, extraHead), id, done, fail), cancel: body.cancel }
        : body;
      // `cache` do page.server.ts, ou "para sempre" numa rota estática (SSG).
      const isr = pageCache(resolved.match?.route.server);
      if (failure) {
        headers.push(["cache-control", "no-store"]);
      } else if (pprRoute && status === 200) {
        // PPR: esta resposta inteira é desta requisição; o Rust aprende que a
        // rota tem shell (diretiva removida da resposta) e o pré-renderiza.
        headers.push(["x-oxact-cache", pprDirective(resolved.match?.route.server)]);
        headers.push(["cache-control", session ? "private, no-cache" : "private, no-store"]);
      } else if (session) {
        headers.push(["cache-control", "private, no-cache"]);
      } else if (context.dynamic) {
        // Leu headers(), cookies() ou connection(): é desta requisição.
        headers.push(["cache-control", "private, no-store"]);
      } else if (isr && status === 200) {
        // Diretiva interna para o Rust (removida da resposta) + cache de CDN:
        // `revalidate;tags;query` (só os parâmetros de `query` entram na chave).
        const revalidate = Math.max(0, Number(isr.revalidate) || 0);
        const list = (values: string[] | undefined) => (values ?? []).filter((v) => !/[;,]/.test(v)).join(",");
        headers.push(["x-oxact-cache", `${revalidate};${list(isr.tags)};${list(isr.query)}`]);
        headers.push(["cache-control", cacheControl(revalidate)]);
      }
      return { body: piped, status, headers };
    }

    /**
     * O shell pronto para o Rust guardar: o HTML (sem o `</body></html>`
     * final quando há buracos: ele vem no fim do resume), os headers, o
     * estado adiado e a diretiva de cache.
     */
    function shellResult(
      html: string,
      postponed: unknown,
      resolved: ResolvedRoute,
      status: number,
      assets: Assets,
      render: ReturnType<typeof createRenderAssets>,
      hydrate: boolean,
    ): Rendered {
      const gate = context.prerender as PrerenderGate;
      const reasons = [...gate.reasons];
      if (postponed && !html) {
        throw new Error(
          `PPR em ${url.pathname}: o shell não completou. Algo fora de um <Suspense> leu a requisição ` +
            `(${reasons.join(", ") || "ou esperou I/O"}); envolva esse trecho em <Suspense> ou <Dynamic> (ADR-0017)`,
        );
      }
      if (postponed && html.endsWith("</body></html>")) html = html.slice(0, -"</body></html>".length);
      const extraHead = headHtml(render, { hydrate, speculation: assetsData?.speculation ?? false });
      if (extraHead) {
        const at = html.indexOf("</head>");
        if (at >= 0) html = html.slice(0, at) + extraHead + html.slice(at);
      }
      const headers: [string, string][] = [["vary", "cookie"]];
      const link = assets.plan ? linkHeader(assets.plan, render.preloads) : "";
      if (link) headers.push(["link", link]);
      const state: PprState | null = postponed
        ? { p: postponed, d: resolved.data ?? null, m: resolved.metadata, s: slotData(resolved) }
        : null;
      return {
        status,
        headers,
        body: EMPTY_BODY,
        shell: {
          html,
          // Só ASCII: o Rust guarda e devolve o texto sem reinterpretar.
          state: state ? asciiJson(state) : null,
          directive: pprDirective(resolved.match?.route.server),
          reasons,
        },
      };
    }

    /** Os buracos: o script da sessão (se houver) e o `resume` do React. */
    function resumeBody(tree: ReactNode, state: PprState, session: SessionView | null): Body {
      let abortResume: ((reason: unknown) => void) | null = null;
      return {
        pipe(host, id, done, fail) {
          if (session) {
            const nonce = input.nonce ? ` nonce="${input.nonce}"` : "";
            host.chunk(id, `<script${nonce}>self.__oxact_session=${inlineJson(session)}</script>`);
          }
          // Na build do Bun o resume é síncrono (os tipos descrevem a do Node).
          const resume = resumeToPipeableStream as unknown as (
            children: ReactNode,
            postponed: unknown,
            options: { nonce?: string; onError(error: unknown): void },
          ) => { pipe(destination: unknown): void; abort(reason?: unknown): void };
          const { pipe, abort } = resume(tree, state.p, {
            nonce: input.nonce,
            onError(error: unknown) {
              if (!signal.aborted && !isNotFoundError(error) && !redirectTarget(error) && !accessStatus(error)) console.error(error);
            },
          });
          abortResume = abort;
          if (signal.aborted) abort(signal.reason);
          else signal.addEventListener("abort", () => abort(signal.reason), { once: true });
          pipe(new HostDestination(host, id, done, fail));
        },
        cancel: (reason) => abortResume?.(reason),
      };
    }

    /**
     * Modo RSC (ADR-0014): a rota já resolvida vira Flight no grafo rsc; o
     * HTML sai dele, com os mesmos providers, headers e regras de cache.
     */
    async function renderRsc(
      rsc: RscRenderer,
      resolved: ResolvedRoute,
      status: number,
      session: SessionView | null,
      assets: Assets,
      bootstrapModules: string[],
      explicit: boolean | undefined,
    ) {
      const render = createRenderAssets(input.nonce);
      const request = { resolved, pathname: url.pathname, searchParams: url.searchParams(), context, signal };
      let routeSignal: unknown = null;
      let body: Body;
      // Span do render (OpenTelemetry): o Flight puro o Rust já conhece.
      if (!flight) (globalThis.__oxact_host as unknown as { traceRender?: (kind: string) => void }).traceRender?.("rsc");
      if (flight) {
        body = rsc.flight(request);
      } else {
        const router = {
          api: SERVER_ROUTER_API,
          // i18n: o caminho do router (sem o prefixo do locale padrão), igual ao do navegador.
        state: { pathname: routerPath(url.pathname), search: url.search, params: resolved.match?.params ?? {} },
        };
        const wrap = (root: ReactNode) => {
          const tree = (
            <SessionContext.Provider value={session}>
              <RouterContext.Provider value={router}>
                <RequestContextReact.Provider value={context}>
                  <RenderAssetsContext.Provider value={render}>{root}</RenderAssetsContext.Provider>
                </RequestContextReact.Provider>
              </RouterContext.Provider>
            </SessionContext.Provider>
          );
          return input.nonce ? <NonceContext.Provider value={input.nonce}>{tree}</NonceContext.Provider> : tree;
        };
        body = await rsc.html({
          ...request,
          wrap,
          nonce: input.nonce,
          bootstrapModules,
          bootstrapScript: bootstrapScript(status, session, null, { formState: input.formState }),
          // Formulário enviado sem JS (forms.rs): o estado do useActionState.
          formState: input.formState,
          // Em dev sempre (o cliente do HMR vem junto); senão, só se a página
          // usar algum Client Component, salvo `hydrate` explícito.
          hydrate: !manifest ? true : explicit === false ? false : explicit === true ? true : null,
          onError(error) {
            if (isNotFoundError(error) || redirectTarget(error) || accessStatus(error)) {
              routeSignal ??= error;
            } else if (!signal.aborted && !resolved.error) {
              if (typeof error === "object" && error) (reported ??= new WeakSet()).add(error);
              console.error(error);
            }
          },
        });
      }
      if (routeSignal && resolved.access === undefined && !resolved.isNotFound && !resolved.error) {
        body.cancel(routeSignal);
        throw routeSignal;
      }
      const headers: [string, string][] = [["vary", "cookie"]];
      const link = assets.plan ? linkHeader(assets.plan, render.preloads) : "";
      if (link && !flight) headers.push(["link", link]);
      const extraHead = flight ? "" : headHtml(render, { hydrate: explicit !== false && !manifest, speculation: assetsData?.speculation ?? false });
      const piped: Body = extraHead
        ? { pipe: (host, id, done, fail) => body.pipe(injectIntoHead(host, extraHead), id, done, fail), cancel: body.cancel }
        : body;
      pushCacheHeaders(headers, resolved, status, session);
      return { body: piped, status, headers };
    }

    /** Cache-Control e a diretiva de ISR (a mesma para HTML e Flight). */
    function pushCacheHeaders(
      headers: [string, string][],
      resolved: ResolvedRoute,
      status: number,
      session: SessionView | null,
    ) {
      const isr = pageCache(resolved.match?.route.server);
      if (resolved.error) {
        headers.push(["cache-control", "no-store"]);
      } else if (session) {
        headers.push(["cache-control", "private, no-cache"]);
      } else if (context.dynamic) {
        headers.push(["cache-control", "private, no-store"]);
      } else if (isr && status === 200) {
        const revalidate = Math.max(0, Number(isr.revalidate) || 0);
        const list = (values: string[] | undefined) => (values ?? []).filter((v) => !/[;,]/.test(v)).join(",");
        headers.push(["x-oxact-cache", `${revalidate};${list(isr.tags)};${list(isr.query)}`]);
        headers.push(["cache-control", cacheControl(revalidate)]);
      }
    }

    /**
     * 500 com o `error.tsx` mais próximo da página; se ele (ou o layout em
     * volta) também falhar, tenta o de cima, depois o `global-error.tsx`.
     */
    async function renderFailure(error: unknown) {
      // Erro de um Server Component: o grafo rsc já o registrou com este digest.
      const fromFlight = flightDigest(error);
      const digest = fromFlight ?? errorDigest();
      if (fromFlight) {
        console.error(`[erro ${digest}] (de um Server Component; detalhes acima)`);
      } else if (!(typeof error === "object" && error && reported?.has(error)) && !signal.aborted) {
        console.error(`[erro ${digest}]`, error);
      } else {
        console.error(`[erro ${digest}] (detalhes acima)`);
      }
      // Em produção o texto do erro fica só no log.
      const message = manifest ? "Internal Server Error" : error instanceof Error ? error.message : String(error);
      const levels: number[] = [];
      const chain = found?.route.levels ?? [];
      for (let i = chain.length - 1; i >= 0; i--) if (chain[i].error) levels.push(i);
      if (found && !routes.globalError) levels.push(0);
      levels.push(-1);
      for (const level of new Set(levels)) {
        if (signal.aborted) break;
        try {
          return await renderRoute({ error: { level, message, digest } });
        } catch {
          // Este nível também quebrou: tenta o de cima.
        }
      }
      return {
        status: 500,
        headers: [["cache-control", "no-store"]] as [string, string][],
        body: await renderHtml(<ErrorDocument />, { signal }),
      };
    }

    // A policy da rota negou no Rust: nada da rota roda, só a página especial.
    if (input.status === 401 || input.status === 403) return await renderRoute(input.status);
    if (flight && !found) return await renderRoute(404);
    // PPR: sem página de erro. O prerender que falha não vira shell (o Rust
    // registra o erro e segue com SSR); o resume que falha deixa o fallback.
    if (phase) return await renderRoute(null);
    try {
      return await renderRoute(null);
    } catch (error) {
      const redirect = redirectTarget(error);
      if (redirect) {
        return {
          status: redirect.status,
          headers: [["location", redirect.url]],
          body: EMPTY_BODY,
        };
      }
      try {
        if (isNotFoundError(error)) return await renderRoute(404);
        const access = accessStatus(error);
        if (access) return await renderRoute(access);
      } catch (inner) {
        return await renderFailure(inner);
      }
      return await renderFailure(error);
    }
  };
  register(handle);

  // PPR: o Rust pede o shell de uma URL (canônica) sem sessão nem headers.
  // `nonce` é um marcador que o Rust troca pelo nonce de cada resposta.
  invokeHandlers.set("oxact:prerender", async (payload) => {
    const { url, nonce, bootstrapModules, locale } = payload as {
      url: string;
      nonce?: string;
      bootstrapModules?: string[];
      locale?: string;
    };
    // Só o locale da URL (o shell é um por locale); nada da requisição.
    const headers = locale && /^[A-Za-z0-9-]{1,35}$/.test(locale) ? `x-oxact-locale\n${locale}` : "";
    const rendered = await handle(
      { url, nonce, bootstrapModules: bootstrapModules ?? [], session: null, kind: "prerender", headers },
      NEVER_ABORTED,
    );
    if (!rendered.shell) throw new Error(`PPR: ${url} não gerou shell`);
    return { status: rendered.status, headers: rendered.headers ?? [], ...rendered.shell };
  });
}
