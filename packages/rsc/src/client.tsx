"use client";

// Client Components da árvore de rotas no modo RSC (ADR-0014): as fronteiras
// de erro e de sinais de rota, que precisam do navegador. A árvore em si vem
// pronta no Flight.

import { accessStatus, isNotFoundError, redirectTarget, useRouter } from "@oxact/router";
import type { ErrorProps } from "@oxact/router";
import { Component, type ComponentType, type ReactNode, useEffect } from "react";

function ClientRedirect({ to }: { to: string }) {
  const router = useRouter();
  useEffect(() => router.replace(to), [router, to]);
  return null;
}

interface BoundaryProps {
  resetKey: string;
  fallback?: ComponentType<ErrorProps>;
  /** Páginas especiais já renderizadas no servidor. */
  notFound: ReactNode;
  forbidden: ReactNode;
  unauthorized: ReactNode;
  children: ReactNode;
}

interface BoundaryState {
  error: unknown;
  resetKey: string;
}

/**
 * Trata, no navegador, `notFound()`, `forbidden()`, `unauthorized()` e
 * `redirect()` lançados num Server Component dentro de um `<Suspense>` (que
 * chegam depois do status) ou num Client Component, e os erros comuns quando
 * o nível tem um `error.tsx` "use client". O sinal chega pelo `digest`.
 */
export class RouteBoundary extends Component<BoundaryProps, BoundaryState> {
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
    if (isNotFoundError(error)) return this.props.notFound;
    const access = accessStatus(error);
    if (access) return access === 403 ? this.props.forbidden : this.props.unauthorized;
    if (this.props.fallback) {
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

/** O `error.tsx` (ou `global-error.tsx`) "use client" de um erro do servidor. */
export function ServerErrorView({
  fallback: Fallback,
  message,
  digest,
}: {
  fallback: ComponentType<ErrorProps>;
  message: string;
  digest?: string;
}) {
  const error = new Error(message) as Error & { digest?: string };
  if (digest) error.digest = digest;
  return <Fallback error={error} reset={reload} />;
}
