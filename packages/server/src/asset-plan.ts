// Funções puras do "só o necessário" por rota (Fase 12), sem depender do
// router: testadas direto no Node (tests/unit/assets.test.mjs).

import { createElement, type ReactNode } from "react";

interface PreloadHint {
  href: string;
  as: string;
  imageSrcSet?: string;
  imageSizes?: string;
}

/** O que o plugin embute no bundle do servidor. */
export interface AssetsData {
  inlineCss: number;
  speculation: "prefetch" | "prerender" | false;
  /** Página (arquivo relativo à raiz, `""` para a não encontrada) → detecção. */
  routes: Record<string, { hydrate: boolean | null; reason: string | null }>;
  css: Record<string, { brotli: number; fonts: string[] }>;
  /** Conteúdo do CSS pequeno o bastante para ir inline. */
  inline: Record<string, string>;
}

export interface RoutePlan {
  /** CSS em `<link>` (o resto foi inline). */
  linkCss: string[];
  /** `<style href precedence>` do CSS inline, para o `<head>` (sem nonce). */
  inlineStyles: ReactNode;
  /** O CSS inline, para montar os `<style>` com o nonce de cada resposta. */
  inline: { href: string; css: string }[];
  fonts: string[];
  /** Parte fixa do header `Link` (CSS e fontes). */
  link: string;
}

/** A rota hidrata? `explicit` é o `hydrate` do `page.server.ts`. */
export function routeHydrates(assets: AssetsData | null | undefined, page: string, explicit: boolean | undefined): boolean {
  if (explicit !== undefined) return explicit;
  const detected = assets?.routes[page]?.hydrate;
  return detected ?? true;
}

/** Decide CSS inline ou link e as fontes da rota (calculado uma vez por rota). */
export function planRoute(assets: AssetsData | null | undefined, css: string[]): RoutePlan {
  if (!assets) return { linkCss: css, inlineStyles: null, inline: [], fonts: [], link: "" };
  const fonts = [...new Set(css.flatMap((href) => assets.css[href]?.fonts ?? []))];
  const total = css.reduce((sum, href) => sum + (assets.css[href]?.brotli ?? Number.POSITIVE_INFINITY), 0);
  const inline = assets.inlineCss > 0 && css.length > 0 && total <= assets.inlineCss && css.every((href) => href in assets.inline);
  const linkCss = inline ? [] : css;
  const inlineStyles = inline
    ? // O React leva para o <head>, deduplica por href e mantém a ordem com
      // os <link> da mesma precedência.
      css.map((href) => createElement("style", { key: href, href, precedence: "default" }, assets.inline[href]))
    : null;
  const link = [
    ...linkCss.map((href) => `<${href}>; rel=preload; as=style`),
    ...fonts.map((href) => `<${href}>; rel=preload; as=font; type="font/${href.endsWith(".woff") ? "woff" : "woff2"}"; crossorigin`),
  ].join(", ");
  const inlineList = inline ? css.map((href) => ({ href, css: assets.inline[href] })) : [];
  return { linkCss, inlineStyles, inline: inlineList, fonts, link };
}

/** Os `<style>` inline com o nonce da CSP (quando a política restringe `style-src`). */
export function inlineStyleElements(plan: RoutePlan, nonce: string | undefined): ReactNode {
  if (!nonce || plan.inline.length === 0) return plan.inlineStyles;
  return plan.inline.map(({ href, css }) => createElement("style", { key: href, href, precedence: "default", nonce }, css));
}

export function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Header `Link` da resposta: o fixo da rota mais as imagens `priority`. */
export function linkHeader(plan: RoutePlan, preloads: PreloadHint[]): string {
  const images = preloads
    .filter((p) => p.as === "image")
    .map((p) => {
      let value = `<${p.href}>; rel=preload; as=image; fetchpriority=high`;
      if (p.imageSrcSet) value += `; imagesrcset="${p.imageSrcSet.replace(/"/g, "%22")}"`;
      if (p.imageSizes) value += `; imagesizes="${p.imageSizes.replace(/"/g, "%22")}"`;
      return value;
    });
  return [plan.link, ...images].filter(Boolean).join(", ").replace(/[\r\n]/g, "");
}

/**
 * Speculation Rules: o navegador (Chromium) busca a próxima página ao passar
 * o mouse num link. Só nas páginas sem JS: nas hidratadas, o `Link` já faz o
 * prefetch dos módulos da rota, e baixar o HTML também seria baixar duas vezes.
 */
export function speculationRules(mode: "prefetch" | "prerender"): string {
  const rule = {
    source: "document",
    where: {
      and: [
        { href_matches: "/*" },
        { not: { href_matches: "/_oxact/*" } },
        { not: { selector_matches: "[data-no-prefetch], [rel~=nofollow], [download], [target=_blank]" } },
      ],
    },
    eagerness: "moderate",
  };
  return JSON.stringify({ [mode]: [rule] });
}

interface ChunkHost {
  chunk(id: number, data: Uint8Array | string): boolean | Promise<boolean>;
}

/** Envolve o host para inserir `html` antes do primeiro `</head>` do stream. */
export function injectIntoHead<H extends ChunkHost>(host: H, html: string): H {
  if (!html) return host;
  let pending = true;
  const chunk = (id: number, data: Uint8Array | string) => {
    if (pending && typeof data === "string") {
      const at = data.indexOf("</head>");
      if (at >= 0) {
        pending = false;
        data = data.slice(0, at) + html + data.slice(at);
      }
    }
    return host.chunk(id, data);
  };
  // O host da ponte é congelado: o método novo vai numa propriedade própria.
  return Object.create(host, { chunk: { value: chunk } }) as H;
}

