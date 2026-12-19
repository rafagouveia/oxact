// `next/font/google`: cada família (`Inter`, `Roboto_Mono`...) vira
// `googleFont("Inter", {...})` no build, pelo plugin `nextCompat()` (ou pelo
// codemod). Este módulo só existe para os tipos e para um erro claro se a
// chamada não passou pelo build.

import type { FontResult } from "@oxact/client/font";

export interface NextGoogleFontOptions {
  weight?: string | string[];
  style?: string | string[];
  subsets?: string[];
  display?: "auto" | "block" | "swap" | "fallback" | "optional";
  variable?: string;
  preload?: boolean;
  fallback?: string[];
  adjustFontFallback?: boolean | string;
  axes?: string[];
}

export type NextFont = FontResult;

function notTransformed(): never {
  throw new Error(
    "next/font/google: a chamada não foi convertida no build. Adicione nextCompat() de @oxact/next/vite ao vite.config.ts " +
      "(antes de oxact()) ou rode o codemod, que troca por googleFont() de @oxact/client/font. As opções precisam ser literais.",
  );
}

// Qualquer família: `import { Inter } from "next/font/google"` resolve para esta função.
const handler: ProxyHandler<Record<string, unknown>> = { get: () => notTransformed };
export default new Proxy({}, handler);
