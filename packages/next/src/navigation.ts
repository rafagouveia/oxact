// `next/navigation` sobre o router do oxact.

// Este módulo serve a Server Components (modo RSC): os sinais de rota vêm de
// `@oxact/router/errors`; os hooks, de um Client Component.

import { forbidden, isRouteSignal, notFound, redirect as nativeRedirect, unauthorized } from "@oxact/router/errors";

export { forbidden, notFound, unauthorized };
export { useParams, usePathname, useSearchParams } from "@oxact/client";
export {
  type AppRouterInstance,
  type NavigateOptions,
  type PrefetchOptions,
  useRouter,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
  useServerInsertedHTML,
} from "./navigation-client.ts";

export const RedirectType = { push: "push", replace: "replace" } as const;
export type RedirectType = (typeof RedirectType)[keyof typeof RedirectType];

/** 307 no servidor; no cliente, `replace`. O `type` é ignorado. */
export function redirect(url: string, _type?: RedirectType): never {
  return nativeRedirect(url as never, 307);
}

/** 308 no servidor; no cliente, `replace`. */
export function permanentRedirect(url: string, _type?: RedirectType): never {
  return nativeRedirect(url as never, 308);
}

/** No navegador e no Next 16 é um `URLSearchParams` só de leitura. */
export const ReadonlyURLSearchParams = URLSearchParams;
export type ReadonlyURLSearchParams = URLSearchParams;

/** Relança os sinais do framework (`notFound()`, `redirect()`...) num `catch`. */
export function unstable_rethrow(error: unknown): void {
  if (isRouteSignal(error)) throw error;
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause !== undefined && cause !== error) unstable_rethrow(cause);
}

