import { createContext, useContext, useSyncExternalStore } from "react";
import { postpone, PrerenderContext } from "./prerender";

/** Sessão já verificada pelo Rust. Os dados são visíveis ao usuário. */
export interface SessionView {
  user: string;
  data: Record<string, unknown>;
}

/** Valor da sessão na renderização do servidor e na hidratação. */
export const SessionContext = createContext<SessionView | null>(null);

/**
 * Trecho que não pode ler a sessão (uma função ou componente `"use cache"`):
 * o valor é o nome do trecho, para a mensagem de erro.
 */
export const SessionForbiddenContext = createContext<string | null>(null);

// No navegador a sessão muda depois de actions como signIn/signOut.
let current: SessionView | null = null;
/**
 * Página com PPR (ADR-0017): o shell veio sem sessão e a sessão chega com os
 * buracos. Na hidratação deles vale a sessão atual, não a do shell.
 */
let partial = false;
const listeners = new Set<() => void>();

export function setClientSession(session: SessionView | null): void {
  current = session;
  for (const listener of listeners) listener();
}

/** Chamado pelo cliente numa página com PPR (ver `partial`). */
export function setPartialHydration(on: boolean): void {
  partial = on;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Usuário da sessão atual, ou `null`. Atualiza sozinho após signIn/signOut. */
export function useSession(): SessionView | null {
  // Prerender do shell (PPR): a sessão nunca entra nele, o trecho vira buraco.
  postpone(useContext(PrerenderContext), "useSession()");
  const forbidden = useContext(SessionForbiddenContext);
  if (forbidden) throw new Error(`useSession() não pode ser usado dentro de ${forbidden}: o resultado é compartilhado entre usuários`);
  const initial = useContext(SessionContext);
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => (partial ? current : initial),
  );
}
