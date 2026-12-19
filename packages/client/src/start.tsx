// Entry de cliente: hidrata o documento renderizado pelo servidor e assume a
// navegação entre rotas sem recarregar a página. Só o entry gerado pelo plugin
// importa este módulo, para o renderizador do navegador não ir ao servidor.

import {
  browserPath,
  chooseSlots,
  type ClientModule,
  findIntercept,
  i18nConfig,
  internalPath,
  isLocalizedRoute,
  isNotFoundError,
  isRouteSignal,
  type Level,
  matchRoute,
  redirectTarget,
  type ResolvedMetadata,
  type ResolvedRoute,
  type ResolvedSlot,
  type RouteModule,
  routerPath,
  type SlotDef,
  type SlotRouteDef,
  type SlotState,
  type ServerErrorInfo,
  RouterContext,
  type RouterApi,
  type RouteTable,
  RouteTree,
  SessionContext,
  type SessionView,
  setClientSession,
  setNavigateHandler,
  setPartialHydration,
  setRefreshHandler,
} from "@oxact/router";
import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { hydrateRoot, type ReactFormState } from "react-dom/client";
import { markInlineStyles } from "./inline-css";

// Sem o plugin (build nativo) e em dev, preserve todos os caminhos.
declare const __OXACT_HAS_SLOTS__: boolean;
declare const __OXACT_HAS_I18N__: boolean;
const hasSlots = typeof __OXACT_HAS_SLOTS__ === "undefined" || __OXACT_HAS_SLOTS__;
const hasI18n = typeof __OXACT_HAS_I18N__ === "undefined" || __OXACT_HAS_I18N__;

declare global {
  interface Window {
    __oxact?: {
      status?: number;
      session?: SessionView | null;
      data?: unknown;
      metadata?: ResolvedMetadata;
      error?: ServerErrorInfo;
      /** Formulário enviado sem JS: o estado do `useActionState` (forms.rs). */
      formState?: ReactFormState;
      /** Dados dos loaders dos slots (rotas paralelas), pelo id do slot. */
      slots?: Record<string, unknown>;
      /** PPR (ADR-0017): o shell veio sem sessão; ela chega com os buracos. */
      ppr?: boolean;
    };
    /** Sessão de uma página com PPR, escrita pelo `resume` antes dos buracos. */
    __oxact_session?: SessionView | null;
  }
}

/** O que cada entrada do histórico guarda: o children e o que cada slot mostrava. */
interface HistoryEntry {
  /** Caminho e query (do navegador) do children: difere da URL numa rota interceptada. */
  main: string;
  slots: SlotState;
}

function savedEntry(): HistoryEntry | null {
  const saved = (history.state as { rr?: HistoryEntry } | null)?.rr;
  return saved && typeof saved.main === "string" && saved.slots ? saved : null;
}

function entryState(entry: HistoryEntry): unknown {
  const current = history.state;
  return { ...(current && typeof current === "object" ? current : {}), rr: entry };
}

const hrefOf = (url: URL) => url.pathname + url.search;

/** Cache das importações: o prefetch e a navegação reaproveitam a mesma promise. */
const loaded = new Map<ClientModule, Promise<RouteModule>>();
function load(loader: ClientModule): Promise<RouteModule> {
  let promise = loaded.get(loader);
  if (!promise) {
    promise = loader();
    // Falhou (ex.: deploy novo removeu o chunk): permite tentar de novo.
    promise.catch(() => loaded.delete(loader));
    loaded.set(loader, promise);
  }
  return promise;
}

async function loadLevel(level: Level<ClientModule>): Promise<Level<RouteModule>> {
  const [layout, loading, error] = await Promise.all([
    level.layout && load(level.layout),
    level.loading && load(level.loading),
    level.error && load(level.error),
  ]);
  // `slots` segue junto: o RouteTree só precisa dos ids (os módulos de cada
  // slot vêm em `resolved.slots`).
  return { layout, loading, error, slots: level.slots as Level<RouteModule>["slots"] };
}

type LoaderResult = { status: number; data?: unknown; redirect?: string; metadata?: ResolvedMetadata };

/** Dados do loader da rota (ou de um slot), rodado no servidor. */
async function fetchData(url: URL, slot?: string): Promise<LoaderResult> {
  const query = `url=${encodeURIComponent(url.pathname + url.search)}${slot ? `&slot=${encodeURIComponent(slot)}` : ""}`;
  const response = await fetch(`/_oxact/data?${query}`, {
    credentials: "same-origin",
    headers: { "x-oxact-data": "1" },
  });
  if (!response.ok && response.headers.get("content-type")?.includes("application/json") !== true) {
    throw new Error(`dados da rota: ${response.status}`);
  }
  return response.json();
}

type Resolution = ResolvedRoute | { redirect: string } | null;

/** Caminho do navegador → o da tabela (i18n: com o locale; identidade sem i18n). */
function toInternal(table: RouteTable<ClientModule>, path: string): string {
  if (!hasI18n || !i18nConfig()) return path;
  return internalPath(path, {
    hostname: location.hostname,
    isPlain: (candidate) => {
      const found = matchRoute(table.routes, candidate);
      return Boolean(found && !isLocalizedRoute(found.route));
    },
  });
}

/** A URL como a barra de endereço a mostra (i18n com `domains`: sem o prefixo do domínio). */
function addressOf(table: RouteTable<ClientModule>, url: URL): URL {
  if (!hasI18n || !i18nConfig()) return url;
  const shown = new URL(url);
  shown.pathname = browserPath(toInternal(table, url.pathname), location.hostname);
  return shown;
}

/**
 * Módulos (e dados) de uma página de slot. `null`: os dados do servidor não
 * vieram (redirect, 404, erro): quem chamou decide (o default, ou a
 * navegação normal numa interceptação).
 */
async function loadSlot(
  slot: SlotDef<ClientModule>,
  route: SlotRouteDef<ClientModule> | null,
  params: Record<string, string | string[]>,
  href: string | null,
  intercept: boolean,
  data: { initial: boolean; value?: unknown },
): Promise<ResolvedSlot | null> {
  const fallback = load(slot.default);
  if (!route || href === null) {
    return { id: slot.id, name: slot.name, page: null, default: await fallback, levels: [], params: {}, href: null, intercept: false };
  }
  const [levels, page, defaultModule, loaded] = await Promise.all([
    Promise.all(route.levels.map(loadLevel)),
    load(route.page),
    fallback,
    !data.initial && route.hasLoader
      ? fetchData(new URL(href, location.href), slot.id).catch((): LoaderResult => ({ status: 500 }))
      : Promise.resolve<LoaderResult>({ status: 200, data: data.value }),
  ]);
  if (loaded.status !== 200 || loaded.redirect) return null;
  return { id: slot.id, name: slot.name, page, default: defaultModule, levels, params, href, intercept, data: loaded.data };
}

function resolveSlots(
  levels: Level<ClientModule>[],
  url: URL,
  options: NonNullable<Parameters<typeof resolve>[2]>,
  table: RouteTable<ClientModule>,
  initial: boolean,
) {
  const choices = chooseSlots(levels, hrefOf(url), {
    previous: options.previous,
    exact: options.exact,
    toInternal: (path) => toInternal(table, path),
  });
  return Promise.all(
    choices.map(async (choice) => {
      const value = options.initialSlots?.[choice.slot.id];
      const data = { initial, value };
      return (
        (await loadSlot(choice.slot, choice.route, choice.params, choice.href, choice.intercept, data)) ??
        (await loadSlot(choice.slot, null, {}, null, false, data))
      );
    }),
  );
}

async function resolve(
  table: RouteTable<ClientModule>,
  url: URL,
  options: {
    forceNotFound?: boolean;
    access?: 401 | 403;
    initialData?: unknown;
    initialMetadata?: ResolvedMetadata;
    /** Dados dos slots que vieram no HTML. */
    initialSlots?: Record<string, unknown>;
    /** Navegação: slot sem página para a URL continua com o que mostrava. */
    previous?: SlotState;
    /** Histórico ou refresh: cada slot volta ao que a entrada guardou. */
    exact?: SlotState;
  } = {},
): Promise<Resolution> {
  const match = options.forceNotFound || options.access ? null : matchRoute(table.routes, toInternal(table, url.pathname));
  /** Páginas especiais (404, 401, 403): só o layout raiz e o arquivo da página. */
  const specialRoute = async (access?: 401 | 403): Promise<ResolvedRoute> => {
    const module = access === 403 ? table.forbidden : access === 401 ? table.unauthorized : table.notFound;
    const [rootLayout, page] = await Promise.all([load(table.rootLayout), module && load(module)]);
    return {
      match: null,
      levels: [],
      page: null,
      rootLayout,
      isNotFound: !access,
      access,
      notFound: access ? undefined : page,
      forbidden: access === 403 ? page : undefined,
      unauthorized: access === 401 ? page : undefined,
    };
  };
  if (options.access) return specialRoute(options.access);
  if (!match || !match.route.page) return options.forceNotFound ? specialRoute() : null;

  const needsData = (match.route.hasLoader || table.serverFirst) && !("initialData" in options);
  const initial = "initialData" in options;
  const slotsPromise = hasSlots ? resolveSlots(match.route.levels, url, options, table, initial) : [];
  const [levels, page, rootLayout, notFound, forbidden, unauthorized, loaded, slotList] = await Promise.all([
    Promise.all(match.route.levels.map(loadLevel)),
    load(match.route.page),
    load(table.rootLayout),
    table.notFound && load(table.notFound),
    table.forbidden && load(table.forbidden),
    table.unauthorized && load(table.unauthorized),
    needsData
      ? fetchData(url)
      : Promise.resolve<LoaderResult>({ status: 200, data: options.initialData, metadata: options.initialMetadata }),
    slotsPromise,
  ]);
  if (loaded.redirect) return { redirect: loaded.redirect };
  if (loaded.status === 404) return specialRoute();
  if (loaded.status === 401 || loaded.status === 403) return specialRoute(loaded.status);
  if (loaded.status >= 400) throw new Error(`dados da rota: ${loaded.status}`);
  return {
    match,
    levels,
    page,
    rootLayout,
    notFound,
    forbidden,
    unauthorized,
    isNotFound: false,
    data: loaded.data,
    metadata: loaded.metadata,
    slots: slotList.length ? Object.fromEntries(slotList.map((slot) => [(slot as ResolvedSlot).id, slot as ResolvedSlot])) : undefined,
  };
}

/** O que os slots mostram agora (vai para o histórico). */
function slotState(resolved: ResolvedRoute): SlotState {
  const state: SlotState = {};
  for (const [id, slot] of Object.entries(resolved.slots ?? {})) {
    state[id] = slot.page && slot.href !== null ? { href: slot.href, intercept: slot.intercept } : null;
  }
  return state;
}

/**
 * Interceptação: o destino casa uma rota `(.)` de um slot já montado. O
 * children fica como está (mesmos dados, mesmo estado) e só o slot troca.
 */
async function intercept(table: RouteTable<ClientModule>, current: View, url: URL): Promise<ResolvedRoute | null> {
  const route = current.resolved.match?.route;
  if (!route || current.resolved.error) return null;
  const found = findIntercept(route.levels as Level<ClientModule>[], toInternal(table, url.pathname));
  if (!found) return null;
  const slot = await loadSlot(found.slot, found.match.route as SlotRouteDef<ClientModule>, found.match.params, hrefOf(url), true, {
    initial: false,
  });
  if (!slot) return null;
  return { ...current.resolved, slots: { ...current.resolved.slots, [found.slot.id]: slot } };
}

interface View {
  url: URL;
  resolved: ResolvedRoute;
  /** Rola para o topo (ou para o hash) depois de renderizar. */
  scroll: boolean;
  /** Caminho e query do children (difere de `url` numa rota interceptada). */
  main: string;
}

function ClientRouter({
  table,
  initial,
  session,
}: {
  table: RouteTable<ClientModule>;
  initial: View;
  session: SessionView | null;
}) {
  const [view, setView] = useState(initial);
  const navigation = useRef(0);
  // A tela atual, para a navegação saber o que os slots mostram.
  const current = useRef(view);
  current.current = view;

  const { api, pop } = useMemo(() => {
    async function go(href: string, mode: "push" | "replace" | "pop") {
      const url = new URL(href, location.href);
      if (url.origin !== location.origin) {
        location.assign(url);
        return;
      }
      const id = ++navigation.current;
      const before = current.current;
      let resolved: Resolution = null;
      let main = hrefOf(url);
      let intercepted = false;
      try {
        if (hasSlots && mode !== "pop") {
          resolved = await intercept(table, before, url);
          if (resolved) {
            main = before.main;
            intercepted = true;
          }
        }
        if (!resolved) {
          const saved = mode === "pop" ? savedEntry() : null;
          if (saved) {
            // Voltar/avançar: a tela exata da entrada (o modal fecha ou reabre).
            main = saved.main;
            resolved = await resolve(table, new URL(saved.main, location.href), { exact: saved.slots });
          } else {
            resolved = await resolve(table, url, { previous: slotState(before.resolved) });
          }
        }
      } catch {
        resolved = null;
      }
      if (id !== navigation.current) return; // outra navegação começou depois
      if (resolved && "redirect" in resolved) {
        void go(resolved.redirect, mode === "push" ? "push" : "replace");
        return;
      }
      if (!resolved) {
        // Rota desconhecida ou falha: o servidor responde (ex.: 404, 500).
        location.assign(url);
        return;
      }
      const shown = addressOf(table, url);
      const entry = entryState({ main: hrefOf(addressOf(table, new URL(main, location.href))), slots: slotState(resolved) });
      if (mode === "push") history.pushState(entry, "", shown);
      if (mode === "replace") history.replaceState(entry, "", shown);
      const view = {
        url: shown,
        resolved,
        scroll: !intercepted && (mode === "push" || mode === "replace"),
        main: hrefOf(addressOf(table, new URL(main, location.href))),
      };
      startTransition(() => setView(view));
    }

    async function refresh() {
      const url = new URL(location.href);
      const id = ++navigation.current;
      const before = current.current;
      let resolved: Resolution;
      try {
        resolved = await resolve(table, new URL(before.main, location.href), { exact: slotState(before.resolved) });
      } catch {
        return;
      }
      if (id !== navigation.current || !resolved) return;
      if ("redirect" in resolved) {
        void go(resolved.redirect, "replace");
        return;
      }
      startTransition(() => setView({ url, resolved, scroll: false, main: before.main }));
    }

    const api: RouterApi = {
      push: (href) => void go(href, "push"),
      replace: (href) => void go(href, "replace"),
      back: () => history.back(),
      // Só os módulos: dados podem mudar até o clique.
      prefetch: (href) => void resolve(table, new URL(href, location.href), { initialData: undefined }).catch(() => {}),
      refresh: () => void refresh(),
    };
    return { api, pop: () => void go(location.href, "pop") };
  }, [table]);

  useEffect(() => {
    setRefreshHandler(api.refresh);
    setNavigateHandler((href) => api.push(href as Parameters<RouterApi["push"]>[0]));
    return () => {
      setRefreshHandler(null);
      setNavigateHandler(null);
    };
  }, [api]);

  useEffect(() => {
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, [pop]);

  useLayoutEffect(() => {
    if (!view.scroll) return;
    const target = view.url.hash && document.getElementById(decodeURIComponent(view.url.hash.slice(1)));
    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [view]);

  const state = useMemo(
    () => ({
      // i18n: o caminho do router, igual ao do SSR (sem o prefixo do padrão).
      pathname: hasI18n && i18nConfig() ? routerPath(toInternal(table, view.url.pathname)) : view.url.pathname,
      search: view.url.search,
      params: view.resolved.match?.params ?? {},
    }),
    [view, table],
  );

  return (
    <SessionContext.Provider value={session}>
      <RouterContext.Provider value={{ api, state }}>
        <RouteTree
          resolved={view.resolved}
          pathname={view.url.pathname}
          searchParams={view.url.searchParams}
        />
      </RouterContext.Provider>
    </SessionContext.Provider>
  );
}

/**
 * PPR (ADR-0017): o shell é o mesmo para todos e não traz a sessão. O
 * `resume` escreve `self.__oxact_session` antes dos buracos; ele pode
 * chegar antes ou depois deste script, e os buracos hidratam com ela.
 */
function partialSession(): SessionView | null {
  setPartialHydration(true);
  const initial = window.__oxact_session ?? null;
  Object.defineProperty(window, "__oxact_session", {
    configurable: true,
    get: () => initial,
    set: (value: SessionView | null) => setClientSession(value ?? null),
  });
  return initial;
}

/** Chamado pelo entry gerado pelo plugin. */
export async function startClient({ routes }: { routes: RouteTable<ClientModule> }): Promise<void> {
  markInlineStyles();
  const url = new URL(location.href);
  const state = window.__oxact;
  const status = state?.status ?? 200;
  const notFound = status === 404;
  const access = status === 401 || status === 403 ? status : undefined;
  let session = state?.session ?? null;
  if (state?.ppr) session = partialSession();
  setClientSession(session);
  // Os módulos da rota precisam estar carregados antes de hidratar, para a
  // árvore do cliente ser igual à do servidor. Os dados vêm embutidos no HTML.
  const initialData = state?.data ?? undefined;
  let resolved = await resolve(routes, url, {
    forceNotFound: notFound || (status === 500 && state?.error?.level === -1),
    access,
    initialData,
    initialMetadata: state?.metadata,
    initialSlots: state?.slots,
  });
  if (!resolved || "redirect" in resolved) resolved = await resolve(routes, url, { forceNotFound: true });
  if (!resolved || "redirect" in resolved) return;
  // Erro do servidor: o mesmo error.tsx (ou global-error) que veio no HTML.
  if (state?.error) {
    resolved.error = state.error;
    if (state.error.level < 0 && routes.globalError) resolved.globalError = await load(routes.globalError);
    if (state.error.level >= 0) resolved.metadata = undefined;
  }
  // notFound() e redirect() são sinais do framework, tratados pelos
  // boundaries: não vão para o console como erro.
  const isSignal = (error: unknown) => isRouteSignal(error) || isNotFoundError(error) || redirectTarget(error) !== null;
  // A entrada inicial também guarda o que os slots mostram (para o voltar).
  const main = hrefOf(url);
  history.replaceState(entryState({ main, slots: slotState(resolved) }), "");
  hydrateRoot(document, <ClientRouter table={routes} initial={{ url, resolved, scroll: false, main }} session={session} />, {
    formState: state?.formState ?? null,
    onCaughtError(error, info) {
      if (!isSignal(error)) console.error(error, info.componentStack);
    },
    onRecoverableError(error) {
      if (!isSignal(error)) console.error(error);
    },
  });
}

