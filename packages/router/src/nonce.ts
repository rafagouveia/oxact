import { createContext, useContext } from "react";

/** Nonce da Content-Security-Policy desta resposta (dado pelo servidor). */
export const NonceContext = createContext<string | undefined>(undefined);

let clientNonce: string | undefined;

/**
 * Nonce da CSP, para `<script nonce={useNonce()}>` próprios do app. No
 * servidor vem da resposta; no navegador, do script de hidratação (o atributo
 * some do HTML, mas a propriedade `nonce` continua). `undefined` sem CSP.
 */
export function useNonce(): string | undefined {
  const nonce = useContext(NonceContext);
  if (nonce !== undefined || typeof document === "undefined") return nonce;
  clientNonce ??= (document.querySelector("script[nonce]") as HTMLScriptElement | null)?.nonce || undefined;
  return clientNonce;
}
