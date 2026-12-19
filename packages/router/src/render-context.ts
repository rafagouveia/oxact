// Contexto de uma renderização no servidor, para os componentes de assets
// (`<Image>`, `<Script>`): o nonce da CSP, as imagens `priority` (que viram o
// header `Link`) e os scripts já emitidos (deduplicação).
//
// É um objeto por requisição, passado por contexto do React: sem
// `AsyncLocalStorage` (ADR-0011). No navegador o contexto fica vazio.

import * as React from "react";
import type { ScriptEntry } from "./script.tsx";

export interface PreloadHint {
  href: string;
  as: "image" | "font" | "style";
  imageSrcSet?: string;
  imageSizes?: string;
  type?: string;
}

export interface RenderAssets {
  /** Nonce da CSP da resposta (ponto de extensão da Fase 10). */
  nonce?: string;
  /** Imagens `priority` vistas no shell, para o header `Link`. */
  preloads: PreloadHint[];
  /** `src` dos `<Script>` já vistos nesta página (deduplicação). */
  scripts: Set<string>;
  /** Os `<Script>` da página, na ordem em que apareceram. */
  scriptEntries: ScriptEntry[];
}

// Em Server Components (condição `react-server`, ADR-0014) o React não tem
// contexto: o módulo continua importável e o contexto fica vazio.
const HAS_CONTEXT = typeof React.createContext === "function";
export const RenderAssetsContext = (HAS_CONTEXT ? React.createContext(null) : null) as React.Context<RenderAssets | null>;

export function useRenderAssets(): RenderAssets | null {
  return HAS_CONTEXT ? React.useContext(RenderAssetsContext) : null;
}

export function createRenderAssets(nonce?: string): RenderAssets {
  return { nonce, preloads: [], scripts: new Set(), scriptEntries: [] };
}
