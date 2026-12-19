import { Component, type ComponentType, type ReactNode, Suspense, useEffect } from "react";
import { useRouter } from "./context";
import { accessStatus, isNotFoundError, redirectTarget } from "./errors";
import { localeAlternates } from "./i18n";
import { MetadataTags, type ResolvedMetadata, staticMetadata } from "./metadata";
import { type LayoutSlots, LayoutSlotsContext } from "./slot-context";
import type { ErrorProps, Params, ResolvedRoute, ResolvedSlot, RouteModule, Segment } from "./types";
import type { Href } from "./typed-routes";

import {
  DefaultError,
  DefaultForbidden,
  DefaultGlobalError,
  DefaultNotFound,
  DefaultUnauthorized,
  SPECIAL_TITLES,
} from "./defaults";

export { DefaultError, DefaultForbidden, DefaultGlobalError, DefaultNotFound, DefaultUnauthorized };


// As mesmas constantes de start.tsx. Sem o plugin, mantenha a árvore completa.
declare const __OXACT_HAS_SLOTS__: boolean;
declare const __OXACT_HAS_I18N__: boolean;
const hasSlots = typeof __OXACT_HAS_SLOTS__ === "undefined" || __OXACT_HAS_SLOTS__;
const hasI18n = typeof __OXACT_HAS_I18N__ === "undefined" || __OXACT_HAS_I18N__;

/** Metadata de cada rota: os módulos não mudam (um HMR gera rotas novas). */
const metadataCache = new WeakMap<object, ResolvedMetadata>();

function ClientRedirect({ to }: { to: string }) {
  const router = useRouter();
  // `to` veio de um redirect() já tipado: aqui é só repassado.
  useEffect(() => router.replace(to as Href), [router, to]);
  return null;
}

interface BoundaryProps {
  resetKey: string;
  fallback?: ComponentType<ErrorProps>;
  notFound?: ComponentType;
  forbidden?: ComponentType;
  unauthorized?: ComponentType;
  children: ReactNode;
}

interface BoundaryState {
  error: unknown;
  resetKey: string;
}

/**
 * Trata erros de uma parte da árvore: `notFound()`, `forbidden()`,
 * `unauthorized()` e `redirect()` lançados na página e erros comuns quando há
 * um `error.tsx` no nível. Reinicia ao trocar de rota.
 */
class RouteBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState) {
    return props.resetKey !== state.resetKey ? { error: null, resetKey: props.resetKey } : null;
  }

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;

    const redirect = redirectTarget(error);
    if (redirect) return <ClientRedirect to={redirect.url} />;
    if (isNotFoundError(error) && this.props.notFound) {
      const NotFound = this.props.notFound;
      return <NotFound />;
    }
    const access = accessStatus(error);
    if (access) {
      const Page = access === 403 ? this.props.forbidden : this.props.unauthorized;
      if (Page) return <Page />;
    }
    if (this.props.fallback && !isNotFoundError(error) && !access) {
      const Fallback = this.props.fallback;
      const asError = error instanceof Error ? error : new Error(String(error));
      return <Fallback error={asError} reset={() => this.setState({ error: null })} />;
    }
    throw error;
  }
}

/** Recarrega a página: o erro veio do servidor, só ele pode tentar de novo. */
function reload() {
  if (typeof location !== "undefined") location.reload();
}

function serverError(info: NonNullable<ResolvedRoute["error"]>): Error {
  const error = new Error(info.message) as Error & { digest?: string };
  if (info.digest) error.digest = info.digest;
  return error;
}

/** Monta layouts, loading, error e página de uma rota já resolvida. */
export function RouteTree({
  resolved,
  pathname,
  searchParams,
  server = false,
  head,
}: {
  resolved: ResolvedRoute;
  pathname: string;
  searchParams: URLSearchParams;
  /**
   * No servidor as fronteiras de erro não fazem nada: o renderizador de
   * streaming do React não usa error boundaries (o erro vai ao Suspense mais
   * próximo ou ao shell). Elas só existem no navegador, sem mudar o HTML. O
   * erro do servidor chega pronto em `resolved.error`.
   */
  server?: boolean;
  /**
   * Só no servidor: elementos que o React leva para o `<head>` (ex.:
   * `<link rel="modulepreload">`), antes do `<title>`. Ficam dentro dos
   * metadados para não mudar a forma da árvore (e o `useId`) do resto.
   */
  head?: ReactNode;
}) {
  const failure = resolved.error;
  if (failure && failure.level < 0) {
    const GlobalError = resolved.globalError?.default ?? DefaultGlobalError;
    return <GlobalError error={serverError(failure)} reset={reload} />;
  }

  const RootLayout = resolved.rootLayout.default;
  if (!RootLayout) throw new Error("app/layout.tsx precisa exportar um componente default");
  const NotFound = resolved.notFound?.default ?? DefaultNotFound;
  const Forbidden = resolved.forbidden?.default ?? DefaultForbidden;
  const Unauthorized = resolved.unauthorized?.default ?? DefaultUnauthorized;

  const special = resolved.access ?? (resolved.isNotFound || !resolved.page || !resolved.match ? 404 : null);
  if (special) {
    const module: RouteModule | undefined =
      special === 403 ? resolved.forbidden : special === 401 ? resolved.unauthorized : resolved.notFound;
    const Page = special === 403 ? Forbidden : special === 401 ? Unauthorized : NotFound;
    const metadata = staticMetadata([resolved.rootLayout, { metadata: { title: SPECIAL_TITLES[special] } }, module]);
    return (
      <RootLayout params={{}}>
        <MetadataTags metadata={metadata} head={head} />
        <Page />
      </RootLayout>
    );
  }

  const match = resolved.match as NonNullable<ResolvedRoute["match"]>;
  const { params } = match;
  const pageModule = resolved.page as RouteModule;
  const Page = pageModule.default;
  if (!Page) throw new Error(`${match.route.path}: page precisa exportar um componente default`);

  const failedAt = failure ? Math.min(failure.level, resolved.levels.length - 1) : -1;
  let metadata = resolved.metadata;
  if (!metadata && failure) {
    metadata = staticMetadata(resolved.levels.slice(0, failedAt + 1).map((level) => level.layout));
  }
  if (!metadata) {
    metadata = metadataCache.get(match.route);
    if (!metadata) {
      metadata = staticMetadata([...resolved.levels.map((level) => level.layout), pageModule]);
      metadataCache.set(match.route, metadata);
    }
  }
  const boundary = (children: ReactNode, fallback?: ComponentType<ErrorProps>) => (
    <RouteBoundary
      resetKey={pathname}
      fallback={fallback}
      notFound={NotFound}
      forbidden={Forbidden}
      unauthorized={Unauthorized}
    >
      {children}
    </RouteBoundary>
  );
  if (hasI18n) metadata = withLocaleAlternates(metadata, match.route, params);
  const page = <Page params={params} searchParams={searchParams} data={resolved.data} />;
  const tags = <MetadataTags metadata={metadata} head={head} />;
  let node: ReactNode = null;
  if (!failure) {
    node = (
      <>
        {tags}
        {server ? page : boundary(page)}
      </>
    );
  }

  for (let i = resolved.levels.length - 1; i >= 0; i--) {
    if (failure && i > failedAt) continue;
    const level = resolved.levels[i];
    if (failure && i === failedAt) {
      // O error.tsx do nível fica dentro do layout do mesmo nível, no lugar
      // do que estaria abaixo dele (como o error boundary do Next).
      const Fallback = level.error?.default ?? DefaultError;
      node = (
        <>
          {tags}
          <Fallback error={serverError(failure)} reset={reload} />
        </>
      );
    } else {
      const Loading = level.loading?.default;
      const ErrorFallback = level.error?.default;
      if (Loading) node = <Suspense fallback={<Loading />}>{node}</Suspense>;
      if (ErrorFallback && !server) node = boundary(node, ErrorFallback);
    }
    const Layout = level.layout?.default;
    if (Layout) {
      const slots = hasSlots && level.slots ? slotProps(level.slots, resolved.slots, params, boundary, server) : null;
      node = (
        <Layout params={params} {...slots}>
          {node}
        </Layout>
      );
      if (hasSlots && level.slots) node = <LayoutSlotsContext.Provider value={slotHrefs(level.slots, resolved.slots)}>{node}</LayoutSlotsContext.Provider>;
    }
  }
  return node;
}

/** `hreflang` automáticos numa página em `[lang]` (salvo se a metadata já os define). */
export function withLocaleAlternates(
  metadata: ResolvedMetadata,
  route: { segments: Segment[] },
  params: Params,
): ResolvedMetadata {
  if (metadata.alternates?.languages) return metadata;
  const languages = localeAlternates(route, params);
  if (!languages) return metadata;
  return { ...metadata, alternates: { ...metadata.alternates, languages } };
}

type Boundary = (children: ReactNode, fallback?: ComponentType<ErrorProps>) => ReactNode;

/** A URL que cada slot do layout mostra (`null`: o `default.tsx`). */
function slotHrefs(slots: Record<string, { id: string }>, resolved: Record<string, ResolvedSlot> | undefined): LayoutSlots {
  const out: LayoutSlots = {};
  for (const [name, def] of Object.entries(slots)) out[name] = resolved?.[def.id]?.href ?? null;
  return out;
}

/** As props `@slot` de um layout: cada slot com os próprios layouts, loading e error. */
function slotProps(
  slots: Record<string, { id: string }>,
  resolved: Record<string, ResolvedSlot> | undefined,
  params: Params,
  boundary: Boundary,
  server: boolean,
): Record<string, ReactNode> {
  const props: Record<string, ReactNode> = {};
  for (const [name, def] of Object.entries(slots)) {
    const slot = resolved?.[def.id];
    props[name] = slot ? <SlotView slot={slot} params={params} boundary={boundary} server={server} /> : null;
  }
  return props;
}

function SlotView({
  slot,
  params,
  boundary,
  server,
}: {
  slot: ResolvedSlot;
  params: Params;
  boundary: Boundary;
  server: boolean;
}) {
  if (!slot.page) {
    const Default = slot.default?.default;
    return Default ? <Default params={params} /> : null;
  }
  const Page = slot.page.default;
  if (!Page) throw new Error(`slot @${slot.name}: page precisa exportar um componente default`);
  const query = slot.href?.includes("?") ? slot.href.slice(slot.href.indexOf("?")) : "";
  const page = <Page params={slot.params} searchParams={new URLSearchParams(query)} data={slot.data} />;
  let node: ReactNode = server ? page : boundary(page);
  for (let i = slot.levels.length - 1; i >= 0; i--) {
    const level = slot.levels[i];
    const Loading = level.loading?.default;
    const ErrorFallback = level.error?.default;
    if (Loading) node = <Suspense fallback={<Loading />}>{node}</Suspense>;
    if (ErrorFallback && !server) node = boundary(node, ErrorFallback);
    const Layout = level.layout?.default;
    if (Layout) node = <Layout params={slot.params}>{node}</Layout>;
  }
  return node;
}
