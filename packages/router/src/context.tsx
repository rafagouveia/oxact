import { createContext, useContext } from "react";
import { i18nConfig, localeOf } from "./i18n";
import type { Href, RouteKey, RoutePath } from "./typed-routes";
import type { Params } from "./types";

export interface RouterApi {
  push(href: Href): void;
  replace(href: Href): void;
  back(): void;
  /** Carrega antecipadamente os módulos da rota. */
  prefetch(href: Href): void;
  /** Busca de novo os dados da rota atual (ex.: depois de uma action). */
  refresh(): void;
}

export interface RouterState {
  pathname: string;
  search: string;
  params: Params;
}

export interface RouterContextValue {
  api: RouterApi;
  state: RouterState;
}

const noop = () => {};

export const RouterContext = createContext<RouterContextValue>({
  api: { push: noop, replace: noop, back: noop, prefetch: noop, refresh: noop },
  state: { pathname: "/", search: "", params: {} },
});

export function useRouter(): RouterApi {
  return useContext(RouterContext).api;
}

/** Com typed routes, o caminho é uma rota do app (dá para montar um `Href` com ele). */
export type Pathname = [RouteKey] extends [never] ? string : RoutePath;

export function usePathname(): Pathname {
  return useContext(RouterContext).state.pathname as Pathname;
}

export function useParams<T extends Params = Params>(): T {
  return useContext(RouterContext).state.params as T;
}

/** i18n: o locale da página atual (o parâmetro de raiz), no SSR e no navegador. */
export function useLocale(): string {
  const config = i18nConfig();
  const pathname = useContext(RouterContext).state.pathname;
  if (!config) return "";
  return localeOf(pathname, config) ?? config.defaultLocale;
}

export function useSearchParams(): URLSearchParams {
  return new URLSearchParams(useContext(RouterContext).state.search);
}

// Depois de uma action bem-sucedida o router recarrega os dados da rota.
let refreshHandler: (() => void) | null = null;

export function setRefreshHandler(handler: (() => void) | null): void {
  refreshHandler = handler;
}

export function refreshAfterAction(): void {
  refreshHandler?.();
}

// `redirect()` numa action chamada com JS: navega no cliente.
let navigateHandler: ((href: string) => void) | null = null;

export function setNavigateHandler(handler: ((href: string) => void) | null): void {
  navigateHandler = handler;
}

export function navigateAfterAction(href: string): void {
  if (navigateHandler) navigateHandler(href);
  else if (typeof location !== "undefined") location.assign(href);
}
