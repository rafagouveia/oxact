// Ambiente `rsc` (condição `react-server`, ADR-0014). Monta a árvore da rota
// com Server Components e a serializa em Flight. Quem chama é o handler do
// SSR (`@oxact/server`), no mesmo isolate: a rota já foi resolvida lá
// (loader, metadata, status), e os módulos de layout e página vêm deste grafo.
//
// O servidor nunca lê Flight vindo do cliente: este arquivo só serializa.

import type { ErrorProps, Params, ResolvedMetadata, ResolvedRoute, ResolvedSlot, RouteModule } from "@oxact/router";
import { localeAlternates } from "@oxact/router/i18n";
import {
  DefaultError,
  DefaultForbidden,
  DefaultGlobalError,
  DefaultNotFound,
  DefaultUnauthorized,
  SPECIAL_TITLES,
} from "@oxact/router/defaults";
import { accessStatus, isNotFoundError, redirectTarget } from "@oxact/router/errors";
import { MetadataTags, staticMetadata } from "@oxact/router/metadata";
import { runWithRequest, type RequestContext } from "@oxact/server/headers";
import { renderToReadableStream } from "@vitejs/plugin-rsc/rsc/server";
import { type ComponentType, type ReactNode, Suspense } from "react";
import routes from "virtual:oxact/routes";
import { RouteBoundary, ServerErrorView } from "./client.tsx";

/** Tabela deste grafo (layouts, páginas, loading, error, especiais). */
export { routes };

export interface FlightRequest {
  /** A rota já resolvida no SSR, com os módulos deste grafo. */
  resolved: ResolvedRoute;
  pathname: string;
  searchParams: URLSearchParams;
  /** `headers()`/`cookies()` dos Server Components. */
  context: RequestContext;
  signal: { readonly aborted: boolean; addEventListener(type: "abort", listener: () => void): void };
}

export interface FlightResult {
  stream: ReadableStream<Uint8Array>;
  /** Algum Client Component apareceu até agora (a página precisa de JS). */
  usesClient(): boolean;
}

type Component = ComponentType<Record<string, unknown>>;

const CLIENT_REFERENCE = Symbol.for("react.client.reference");

/** O componente é um Client Component (`"use client"`)? */
function isClient(component: unknown): boolean {
  return (component as { $$typeof?: symbol } | undefined)?.$$typeof === CLIENT_REFERENCE;
}

const warned = new Set<string>();
function warnOnce(key: string, message: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[oxact] ${message}`);
}

/** Identificador curto de um erro: aparece no log e no navegador (`error.digest`). */
function errorDigest(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * O erro de servidor de um nível (500): com `error.tsx` "use client", ele
 * mesmo (o `reset` recarrega); sem, o padrão, que é Server Component.
 */
function errorView(Fallback: Component | undefined, Default: Component, info: { message: string; digest?: string }) {
  if (Fallback && isClient(Fallback)) {
    return <ServerErrorView fallback={Fallback as unknown as ComponentType<ErrorProps>} message={info.message} digest={info.digest} />;
  }
  const View = Fallback ?? Default;
  return <View error={{ message: info.message, digest: info.digest }} />;
}

const metadataCache = new WeakMap<object, ResolvedMetadata>();

/** A mesma composição do `RouteTree` (@oxact/router), em Server Components. */
function routeTree({ resolved, pathname, searchParams }: FlightRequest): ReactNode {
  const failure = resolved.error;
  if (failure && failure.level < 0) {
    return errorView(resolved.globalError?.default as Component, DefaultGlobalError as Component, failure);
  }

  const RootLayout = resolved.rootLayout.default as Component | undefined;
  if (!RootLayout) throw new Error("app/layout.tsx precisa exportar um componente default");
  const NotFound = (resolved.notFound?.default ?? DefaultNotFound) as Component;
  const Forbidden = (resolved.forbidden?.default ?? DefaultForbidden) as Component;
  const Unauthorized = (resolved.unauthorized?.default ?? DefaultUnauthorized) as Component;

  const special = resolved.access ?? (resolved.isNotFound || !resolved.page || !resolved.match ? 404 : null);
  if (special) {
    const module: RouteModule | undefined =
      special === 403 ? resolved.forbidden : special === 401 ? resolved.unauthorized : resolved.notFound;
    const Page = special === 403 ? Forbidden : special === 401 ? Unauthorized : NotFound;
    const metadata = staticMetadata([resolved.rootLayout, { metadata: { title: SPECIAL_TITLES[special] } }, module]);
    return (
      <RootLayout params={{}}>
        <MetadataTags metadata={metadata} />
        <Page />
      </RootLayout>
    );
  }

  const match = resolved.match as NonNullable<ResolvedRoute["match"]>;
  const { params } = match;
  const pageModule = resolved.page as RouteModule;
  const Page = pageModule.default as Component | undefined;
  if (!Page) throw new Error(`${match.route.path}: page precisa exportar um componente default`);

  const failedAt = failure ? Math.min(failure.level, resolved.levels.length - 1) : -1;
  let metadata = resolved.metadata;
  if (!metadata && failure) metadata = staticMetadata(resolved.levels.slice(0, failedAt + 1).map((level) => level.layout));
  if (!metadata) {
    metadata = metadataCache.get(match.route);
    if (!metadata) {
      metadata = staticMetadata([...resolved.levels.map((level) => level.layout), pageModule]);
      metadataCache.set(match.route, metadata);
    }
  }

  // As páginas especiais vão prontas para a fronteira do cliente (um elemento
  // só por requisição: o Flight o serializa uma vez).
  const notFound = <NotFound />;
  const forbidden = <Forbidden />;
  const unauthorized = <Unauthorized />;
  const boundary = (children: ReactNode, fallback?: Component, file = "error.tsx") => {
    if (fallback && !isClient(fallback)) {
      warnOnce(
        `error:${file}`,
        `${file}: no modo RSC o error.tsx precisa de "use client" para tratar erros no navegador; sem ele, só o erro do servidor aparece`,
      );
      fallback = undefined;
    }
    return (
      <RouteBoundary
        resetKey={pathname}
        fallback={fallback as unknown as ComponentType<ErrorProps> | undefined}
        notFound={notFound}
        forbidden={forbidden}
        unauthorized={unauthorized}
      >
        {children}
      </RouteBoundary>
    );
  };

  // i18n: `hreflang` automáticos numa página em `[lang]`.
  if (!metadata.alternates?.languages) {
    const languages = localeAlternates(match.route, params);
    if (languages) metadata = { ...metadata, alternates: { ...metadata.alternates, languages } };
  }
  // Client Component como página: as props passam pelo Flight (só JSON).
  const pageProps = isClient(Page)
    ? { params, searchParams: Object.fromEntries(searchParams), data: resolved.data }
    : { params, searchParams, data: resolved.data };
  const tags = <MetadataTags metadata={metadata} />;
  let node: ReactNode = null;
  if (!failure) {
    node = (
      <>
        {tags}
        {boundary(<Page {...pageProps} />)}
      </>
    );
  }

  for (let i = resolved.levels.length - 1; i >= 0; i--) {
    if (failure && i > failedAt) continue;
    const level = resolved.levels[i];
    if (failure && i === failedAt) {
      node = (
        <>
          {tags}
          {errorView(level.error?.default as Component | undefined, DefaultError as Component, failure)}
        </>
      );
    } else {
      const Loading = level.loading?.default as Component | undefined;
      const ErrorFallback = level.error?.default as Component | undefined;
      if (Loading) node = <Suspense fallback={<Loading />}>{node}</Suspense>;
      if (ErrorFallback) node = boundary(node, ErrorFallback, `error.tsx do nível ${i} de ${match.route.path}`);
    }
    const Layout = level.layout?.default as Component | undefined;
    if (Layout) {
      // Rotas paralelas: cada `@slot` da pasta vira uma prop do layout.
      const slots: Record<string, ReactNode> = {};
      for (const [name, def] of Object.entries(level.slots ?? {})) {
        const slot = resolved.slots?.[def.id];
        slots[name] = slot ? slotTree(slot, params, boundary) : null;
      }
      node = (
        <Layout params={params} {...slots}>
          {node}
        </Layout>
      );
    }
  }
  return node;
}

/** O que um slot mostra: a página (com os layouts, loading e error dele) ou o default. */
function slotTree(
  slot: ResolvedSlot,
  params: Params,
  boundary: (children: ReactNode, fallback?: Component, file?: string) => ReactNode,
): ReactNode {
  if (!slot.page) {
    const Default = slot.default?.default as Component | undefined;
    return Default ? <Default params={params} /> : null;
  }
  const Page = slot.page.default as Component | undefined;
  if (!Page) throw new Error(`slot @${slot.name}: page precisa exportar um componente default`);
  const query = slot.href?.includes("?") ? slot.href.slice(slot.href.indexOf("?")) : "";
  const props = isClient(Page)
    ? { params: slot.params, searchParams: Object.fromEntries(new URLSearchParams(query)), data: slot.data }
    : { params: slot.params, searchParams: new URLSearchParams(query), data: slot.data };
  let node: ReactNode = boundary(<Page {...props} />);
  for (let i = slot.levels.length - 1; i >= 0; i--) {
    const level = slot.levels[i];
    const Loading = level.loading?.default as Component | undefined;
    const ErrorFallback = level.error?.default as Component | undefined;
    if (Loading) node = <Suspense fallback={<Loading />}>{node}</Suspense>;
    if (ErrorFallback) node = boundary(node, ErrorFallback, `error.tsx do slot @${slot.name}`);
    const Layout = level.layout?.default as Component | undefined;
    if (Layout) node = <Layout params={slot.params}>{node}</Layout>;
  }
  return node;
}

/**
 * Serializa a rota em Flight. Sinais de rota (`notFound()`, `redirect()`,
 * `forbidden()`...) lançados num Server Component vão ao SSR e ao navegador
 * pelo `digest` do erro, como qualquer erro; os outros erros saem com um
 * `digest` aleatório e o texto fica só no log.
 */
export function render(request: FlightRequest): FlightResult {
  let client = false;
  const stream = runWithRequest(request.context, () =>
    renderToReadableStream<{ root: ReactNode; params: unknown }>(
      // `params` vai junto para o `useParams()` dos Client Components.
      { root: routeTree(request), params: request.resolved.match?.params ?? {} },
      {
        signal: request.signal as AbortSignal,
        onError(error: unknown) {
          if (isNotFoundError(error) || redirectTarget(error) || accessStatus(error)) {
            return (error as { digest: string }).digest;
          }
          if (request.signal.aborted) return undefined;
          const digest = errorDigest();
          console.error(`[erro ${digest}]`, error);
          return digest;
        },
      },
      {
        onClientReference({ id, name }: { id: string; name: string }) {
          // A fronteira de rota é do framework: sozinha não pede JS (sem
          // nenhum Client Component, nada no navegador pode lançar um sinal).
          const boundary = RouteBoundary as unknown as { $$id?: string };
          if (boundary.$$id !== `${id}#${name}`) client = true;
        },
      },
    ),
  );
  return { stream, usesClient: () => client };
}
