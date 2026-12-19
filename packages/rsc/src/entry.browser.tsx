// Navegador no modo RSC (ADR-0014): hidrata a partir do Flight que veio
// inline no HTML e navega pedindo o Flight da próxima rota em
// `GET /_oxact/rsc/<caminho>`, que passa pelos redirects, pelo proxy e
// pelas policies como a página. Server Functions em Flight não existem: as
// actions continuam com os stubs JSON do ADR-0003.

import {
  isRouteSignal,
  RouterContext,
  type RouterApi,
  routerPathOf,
  SessionContext,
  type SessionView,
  setClientSession,
  setNavigateHandler,
  setRefreshHandler,
} from "@oxact/router";
import type { Params } from "@oxact/router";
import { createFromReadableStream, setServerCallback } from "@vitejs/plugin-rsc/browser";
import { type ReactNode, startTransition, use, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { hydrateRoot } from "react-dom/client";

declare const __OXACT_HAS_I18N__: boolean;
const hasI18n = typeof __OXACT_HAS_I18N__ === "undefined" || __OXACT_HAS_I18N__;

declare global {
  interface Window {
    __rr_flight?: string[];
    __oxact?: { status?: number; session?: SessionView | null; formState?: unknown };
  }
}

type Payload = { root: ReactNode; params: Params };

/** O HMR do Vite (só em dev). */
const hot = (import.meta as unknown as { hot?: { on(event: string, fn: () => void): void; off(event: string, fn: () => void): void } })
  .hot;

/** O Flight inline vira um stream; os <script> que chegam depois entram nele. */
function inlineFlight(): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      const queue = (window.__rr_flight ??= []);
      for (const text of queue) controller.enqueue(encoder.encode(text));
      queue.length = 0;
      queue.push = (...items: string[]) => {
        for (const text of items) controller.enqueue(encoder.encode(text));
        return 0;
      };
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => controller.close(), { once: true });
      } else {
        controller.close();
      }
    },
  });
}

/** Resposta da navegação que não é Flight: redirect ou "navegue de verdade". */
interface Directive {
  status?: number;
  redirect?: string;
  document?: boolean;
}

const PREFETCH_MS = 10_000;
const prefetched = new Map<string, { at: number; response: Promise<Response> }>();

function flightUrl(url: URL): string {
  // `/` é `/_oxact/rsc` (sem a barra final, que seria outra rota).
  return `/_oxact/rsc${url.pathname === "/" ? "" : url.pathname}${url.search}`;
}

function request(url: URL, fresh = false): Promise<Response> {
  const key = url.pathname + url.search;
  if (!fresh) {
    const cached = prefetched.get(key);
    prefetched.delete(key);
    if (cached && Date.now() - cached.at < PREFETCH_MS) return cached.response;
  }
  return fetch(flightUrl(url), {
    credentials: "same-origin",
    headers: { accept: "text/x-component", "x-oxact-rsc": "1" },
  });
}

interface View {
  url: URL;
  payload: Promise<Payload>;
  scroll: boolean;
}

/** Troca a página mostrada (definido pela raiz quando ela monta). */
let show: ((view: View) => void) | null = null;
let navigation = 0;

async function go(href: string, mode: "push" | "replace" | "pop", scroll = mode !== "pop", fresh = false) {
  const url = new URL(href, location.href);
  if (url.origin !== location.origin) {
    location.assign(url);
    return;
  }
  const id = ++navigation;
  let response: Response;
  try {
    response = await request(url, fresh);
  } catch (error) {
    console.error("[oxact] navegação por Flight falhou; recarregando", error);
    location.assign(url);
    return;
  }
  if (id !== navigation) return;
  const type = response.headers.get("content-type") ?? "";
  if (type.startsWith("application/json")) {
    const directive = (await response.json().catch(() => ({}))) as Directive;
    if (id !== navigation) return;
    if (directive.redirect) {
      void go(directive.redirect, mode === "pop" ? "replace" : mode);
      return;
    }
    location.assign(url);
    return;
  }
  if (!type.startsWith("text/x-component") || !response.body) {
    console.error(`[oxact] navegação por Flight: resposta ${response.status} ${type}; recarregando`);
    location.assign(url);
    return;
  }
  const payload = createFromReadableStream<Payload>(response.body);
  try {
    await payload;
  } catch (error) {
    console.error("[oxact] navegação por Flight falhou; recarregando", error);
    location.assign(url);
    return;
  }
  if (id !== navigation || !show) return;
  if (mode === "push") history.pushState(null, "", url);
  if (mode === "replace") history.replaceState(null, "", url);
  show({ url, payload, scroll });
}

const api: RouterApi = {
  push: (href) => void go(href, "push"),
  replace: (href) => void go(href, "replace"),
  back: () => history.back(),
  prefetch(href) {
    const url = new URL(href, location.href);
    if (url.origin !== location.origin) return;
    const key = url.pathname + url.search;
    const cached = prefetched.get(key);
    if (cached && Date.now() - cached.at < PREFETCH_MS) return;
    const response = request(url, true);
    // Limite também os URLs que nunca chegam a ser visitados.
    if (prefetched.size >= 16) prefetched.clear();
    response.catch(() => {
      if (prefetched.get(key)?.response === response) prefetched.delete(key);
    });
    prefetched.set(key, { at: Date.now(), response });
  },
  // Depois de uma action: o Flight da rota atual de novo, sem rolar.
  refresh() {
    prefetched.clear();
    void go(location.pathname + location.search, "replace", false, true);
  },
};

function Root({ initial, session }: { initial: View; session: SessionView | null }) {
  const [view, setView] = useState(initial);

  useLayoutEffect(() => {
    show = (next) => startTransition(() => setView(next));
    return () => {
      show = null;
    };
  }, []);

  useEffect(() => {
    const pop = () => void go(location.href, "pop");
    addEventListener("popstate", pop);
    setRefreshHandler(api.refresh);
    // `redirect()` numa action chamada com JS: navegação por Flight.
    setNavigateHandler((href) => {
      prefetched.clear();
      void go(href, "push");
    });
    // Server Component editado em dev: pede o Flight de novo.
    const update = () => api.refresh();
    hot?.on("rsc:update", update);
    return () => {
      removeEventListener("popstate", pop);
      setRefreshHandler(null);
      setNavigateHandler(null);
      hot?.off("rsc:update", update);
    };
  }, []);

  useLayoutEffect(() => {
    if (!view.scroll) return;
    const target = view.url.hash && document.getElementById(decodeURIComponent(view.url.hash.slice(1)));
    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [view]);

  const payload = use(view.payload);
  const state = useMemo(
    // i18n: o caminho do router, igual ao do SSR (sem o prefixo do locale padrão).
    () => ({ pathname: hasI18n ? routerPathOf(view.url.pathname, location.hostname) : view.url.pathname, search: view.url.search, params: payload.params ?? {} }),
    [view, payload],
  );
  return (
    <SessionContext.Provider value={session}>
      <RouterContext.Provider value={{ api, state }}>
        <FlightRoot payload={view.payload} />
      </RouterContext.Provider>
    </SessionContext.Provider>
  );
}

/** A raiz da árvore do Flight: a mesma forma do SSR (`ssr.tsx`). */
function FlightRoot({ payload }: { payload: Promise<Payload> }) {
  return use(payload).root;
}

setServerCallback(() => {
  throw new Error("oxact: Server Functions em Flight não são suportadas; use actions (ADR-0003)");
});

const session = window.__oxact?.session ?? null;
setClientSession(session);
const initial: View = {
  url: new URL(location.href),
  payload: createFromReadableStream<Payload>(inlineFlight()),
  scroll: false,
};
hydrateRoot(document, <Root initial={initial} session={session} />, {
  // Formulário enviado sem JS: o mesmo estado do useActionState que o SSR usou.
  formState: (window.__oxact?.formState ?? null) as never,
  onCaughtError(error, info) {
    if (!isRouteSignal(error)) console.error(error, info.componentStack);
  },
  onRecoverableError(error) {
    if (!isRouteSignal(error)) console.error(error);
  },
});
