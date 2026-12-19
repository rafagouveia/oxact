// Só o necessário, por rota (Fase 12): o servidor decide, com o relatório do
// build (`virtual:oxact/assets`),
//
// - se a página hidrata (detecção automática, `hydrate` explícito vence);
// - se o CSS da rota vai inline (`<style>`, abaixo do teto) ou em `<link>`;
// - quais fontes têm preload (só as do CSS da rota);
// - o header `Link: rel=preload` (CSS, fontes e a imagem `priority`), que uma
//   CDN transforma em 103 Early Hints;
// - o que entra no `<head>` fora do React: `<Script>` e Speculation Rules.

import { createRenderAssets, type RenderAssets } from "@oxact/router/render-context";
import { type ScriptEntry, scriptLoaderSource } from "@oxact/router/script";
import { type AssetsData, attr, speculationRules } from "./asset-plan.ts";

export * from "./asset-plan.ts";

/** O HTML que vai antes do `</head>`, fora da árvore do React. */
export function headHtml(render: RenderAssets, options: { hydrate: boolean; speculation: AssetsData["speculation"] }): string {
  const nonce = render.nonce ? ` nonce="${attr(render.nonce)}"` : "";
  let html = "";
  for (const entry of render.scriptEntries) {
    if (entry.strategy !== "beforeInteractive") continue;
    html += `<script src="${attr(entry.src)}"${scriptAttributes(entry, render.nonce)}></script>`;
  }
  if (!options.hydrate) {
    if (render.scriptEntries.some((e) => e.strategy !== "beforeInteractive")) {
      html += `<script${nonce}>${scriptLoaderSource(render.scriptEntries)}</script>`;
    }
    if (options.speculation) {
      html += `<script type="speculationrules"${nonce}>${speculationRules(options.speculation)}</script>`;
    }
  }
  return html;
}

function scriptAttributes(entry: ScriptEntry, nonce: string | undefined): string {
  let out = "";
  if (entry.id) out += ` id="${attr(entry.id)}"`;
  if (entry.crossOrigin) out += ` crossorigin="${attr(entry.crossOrigin)}"`;
  if (entry.integrity) out += ` integrity="${attr(entry.integrity)}"`;
  if (entry.referrerPolicy) out += ` referrerpolicy="${attr(entry.referrerPolicy)}"`;
  const n = entry.nonce ?? nonce;
  if (n) out += ` nonce="${attr(n)}"`;
  return out;
}

export { createRenderAssets };
export type { RenderAssets };
