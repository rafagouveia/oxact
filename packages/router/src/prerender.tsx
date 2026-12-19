import * as React from "react";
import type { ReactNode } from "react";

/**
 * PPR (ADR-0017): o shell da página é pré-renderizado sem a requisição. O que
 * depende dela (sessão, `headers()`, `cookies()`, `connection()`, `<Dynamic>`)
 * vira um buraco: o componente suspende para sempre durante o prerender, o
 * React o adia (`postponed`) e o `resume` o renderiza em cada requisição.
 */
export interface PrerenderGate {
  /** Nunca resolve: suspender nela é o que marca o buraco. */
  readonly hole: Promise<never>;
  /** O que pediu cada buraco (para a mensagem de erro do shell). */
  readonly reasons: Set<string>;
}

/**
 * Fornecido só durante o prerender do shell. No grafo de Server Components
 * (`react-server`, ADR-0014) não há contexto: o PPR não existe lá.
 */
export const PrerenderContext = (
  typeof React.createContext === "function" ? React.createContext<PrerenderGate | null>(null) : null
) as React.Context<PrerenderGate | null>;

export function createPrerenderGate(): PrerenderGate {
  const hole = new Promise<never>(() => {});
  // `use()` de uma promise pendente marcada assim não espera nada novo.
  (hole as Promise<never> & { status?: string }).status = "pending";
  return { hole, reasons: new Set() };
}

/** Suspende para sempre se `gate` existir (prerender do shell). */
export function postpone(gate: PrerenderGate | null | undefined, api: string): void {
  if (!gate) return;
  gate.reasons.add(api);
  React.use(gate.hole);
}

function DynamicGate({ children }: { children: ReactNode }) {
  postpone(React.useContext(PrerenderContext), "<Dynamic>");
  return children;
}

export interface DynamicProps {
  /** O que o shell mostra até o buraco chegar (vai no shell, sem dado da requisição). */
  fallback?: ReactNode;
  children: ReactNode;
}

/**
 * Buraco explícito do PPR: `children` nunca entra no shell, só no `resume`
 * de cada requisição. Fora de uma rota com `ppr`, é um `<Suspense>` comum.
 */
export function Dynamic({ fallback = null, children }: DynamicProps) {
  return (
    <React.Suspense fallback={fallback}>
      <DynamicGate>{children}</DynamicGate>
    </React.Suspense>
  );
}
