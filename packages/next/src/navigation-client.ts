"use client";

// Os hooks de `next/navigation` (Client Components).

import { usePathname, useRouter as useNativeRouter } from "@oxact/client";
import { useLayoutSlots } from "@oxact/router";
import { useMemo } from "react";

export interface NavigateOptions {
  /** Aceito e ignorado: a navegação sempre rola para o topo (ou para o `#hash`). */
  scroll?: boolean;
}

export interface PrefetchOptions {
  kind?: unknown;
  onInvalidate?: () => void;
}

export interface AppRouterInstance {
  push(href: string, options?: NavigateOptions): void;
  replace(href: string, options?: NavigateOptions): void;
  back(): void;
  forward(): void;
  refresh(): void;
  prefetch(href: string, options?: PrefetchOptions): void;
}

/** `useRouter()` do App Router. */
export function useRouter(): AppRouterInstance {
  const router = useNativeRouter();
  return useMemo(
    () => ({
      push: (href: string) => router.push(href as never),
      replace: (href: string) => router.replace(href as never),
      back: () => router.back(),
      forward: () => {
        if (typeof history !== "undefined") history.forward();
      },
      refresh: () => router.refresh(),
      prefetch: (href: string) => router.prefetch(href as never),
    }),
    [router],
  );
}

const segmentsOf = (path: string) =>
  path
    .split("?")[0]
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));

/**
 * Os segmentos selecionados. `children` (padrão): os do caminho atual, como se
 * o hook fosse chamado no layout raiz. Com o nome de um slot (`"modal"`), os
 * da URL que esse slot do layout mais próximo mostra; `[]` no `default.tsx`.
 */
export function useSelectedLayoutSegments(parallelRoutesKey = "children"): string[] {
  const pathname = usePathname() as string;
  const slots = useLayoutSlots();
  if (parallelRoutesKey === "children") return segmentsOf(pathname);
  const href = slots?.[parallelRoutesKey];
  return href ? segmentsOf(href) : [];
}

/** O primeiro segmento selecionado (`null` na raiz ou com o slot no `default.tsx`). */
export function useSelectedLayoutSegment(parallelRoutesKey?: string): string | null {
  return useSelectedLayoutSegments(parallelRoutesKey)[0] ?? null;
}

/** Não suportado: não há como injetar HTML no stream do SSR. */
export function useServerInsertedHTML(_callback: () => unknown): void {
  throw new Error(
    "useServerInsertedHTML não é suportado no oxact: CSS-in-JS em runtime não funciona; use CSS Modules, Tailwind ou um CSS-in-JS que extrai no build",
  );
}
