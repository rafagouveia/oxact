// `<Cached>` em Server Components (ADR-0014): guarda o HTML de uma subárvore
// só de servidor. O trecho é renderizado à parte (HTML, pelo renderizador do
// SSR) e entra no Flight como HTML pronto; o navegador não o hidrata.
//
// Um Client Component dentro dele exigiria guardar Flight e relê-lo no
// servidor (o padrão do GHSA-xqc2): não é suportado. Em dev vira erro; em
// produção o trecho sai sem cache, com um aviso no log.

import type { ReactNode } from "react";

interface Renderer {
  html(id: string, children: ReactNode, options: { ttl: number; tags: string[] }, router: unknown): string;
  production?: boolean;
}

export interface CachedProps {
  /** Identifica o conteúdo: inclua o que o diferencia (ex.: `produto:${id}`). */
  id: string;
  /** Segundos (padrão: 60). */
  ttl?: number;
  /** Invalidação com `revalidateTag`. */
  tags?: string[];
  children: ReactNode;
}

const RENDERER = Symbol.for("oxact.fragmentRenderer");
const CONTENTS = { display: "contents" } as const;
const NO_ROUTER = {
  api: { push() {}, replace() {}, back() {}, prefetch() {}, refresh() {} },
  state: { pathname: "/", search: "", params: {} },
};
const warned = new Set<string>();

export function Cached({ id, ttl = 60, tags = [], children }: CachedProps) {
  const renderer = (globalThis as { [RENDERER]?: Renderer | null })[RENDERER];
  if (!renderer) return <div data-rr-fragment={id} style={CONTENTS}>{children}</div>;
  let html: string;
  try {
    html = renderer.html(id, children, { ttl, tags }, NO_ROUTER);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const message =
      `<Cached id="${id}">: no modo RSC o conteúdo precisa ser só de servidor, síncrono e sem hooks ` +
      `(Client Component, Suspense ou dado assíncrono dentro dele não são suportados; ADR-0014). Causa: ${reason}`;
    if (!renderer.production) throw new Error(message);
    if (!warned.has(id)) {
      warned.add(id);
      console.warn(`[oxact] ${message}. O trecho sai sem cache.`);
    }
    return <div data-rr-fragment={id} style={CONTENTS}>{children}</div>;
  }
  return <div data-rr-fragment={id} style={CONTENTS} dangerouslySetInnerHTML={{ __html: html }} />;
}
