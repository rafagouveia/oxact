// `googleFont()` e `localFont()`: como o `next/font`. O plugin do Vite troca
// cada chamada, no build, por um objeto com `className`, `style` e `variable`,
// e gera o `@font-face` (servido do próprio domínio, com fallback ajustada).
// As opções precisam ser literais: o build as lê sem executar o código.

export interface FontResult {
  /** Classe que aplica a fonte (`font-family`, e peso/estilo se forem únicos). */
  className: string;
  style: { fontFamily: string; fontWeight?: number; fontStyle?: string };
  /** Classe que define a variável CSS pedida em `variable` (ou `""`). */
  variable: string;
}

interface FontCommon {
  display?: "auto" | "block" | "swap" | "fallback" | "optional";
  /** Nome da variável CSS, ex.: `--font-inter`. */
  variable?: string;
  /** Famílias depois da fallback ajustada. */
  fallback?: string[];
  /** Fallback com métricas ajustadas (padrão: Arial; `false` desliga). */
  adjustFontFallback?: boolean | "Arial" | "Times New Roman";
  /** Preload nas rotas que usam a fonte (padrão: sim). */
  preload?: boolean;
}

export interface GoogleFontOptions extends FontCommon {
  /** Pesos, ou `"variable"` (padrão) para a fonte variável. */
  weights?: (number | string)[] | "variable";
  styles?: ("normal" | "italic")[];
  /** Subsets (padrão: `["latin"]`). Só eles entram no CSS. */
  subsets?: string[];
}

export interface LocalFontOptions extends FontCommon {
  /** Caminho relativo ao arquivo que chama, ou uma lista com peso e estilo. */
  src: string | { path: string; weight?: string; style?: string }[];
  weight?: string;
  style?: string;
  family?: string;
}

function untransformed(family: string): FontResult {
  console.warn(`[oxact] a fonte ${family} não passou pelo plugin do Vite: usando a família do sistema`);
  return { className: "", style: { fontFamily: family }, variable: "" };
}

export function googleFont(family: string, _options?: GoogleFontOptions): FontResult {
  return untransformed(family);
}

export function localFont(options: LocalFontOptions): FontResult {
  return untransformed(options.family ?? "sans-serif");
}
