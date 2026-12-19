// `next/font/local`: vira `localFont({...})` no build, pelo plugin
// `nextCompat()` (ou pelo codemod).

import type { FontResult } from "@oxact/client/font";

export interface NextLocalFontOptions {
  src: string | { path: string; weight?: string; style?: string }[];
  display?: "auto" | "block" | "swap" | "fallback" | "optional";
  weight?: string;
  style?: string;
  variable?: string;
  preload?: boolean;
  fallback?: string[];
  adjustFontFallback?: "Arial" | "Times New Roman" | false;
  declarations?: { prop: string; value: string }[];
}

export default function localFont(_options: NextLocalFontOptions): FontResult {
  throw new Error(
    "next/font/local: a chamada não foi convertida no build. Adicione nextCompat() de @oxact/next/vite ao vite.config.ts " +
      "(antes de oxact()) ou rode o codemod, que troca por localFont() de @oxact/client/font. As opções precisam ser literais.",
  );
}
