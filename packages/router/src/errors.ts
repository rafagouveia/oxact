// Sinais lançados durante a renderização, tratados pelo framework.

import type { Href } from "./typed-routes";

const NOT_FOUND = "OXACT_NOT_FOUND";
const REDIRECT = "OXACT_REDIRECT";

interface SignalError extends Error {
  digest: string;
}

/** Interrompe a renderização e mostra a página not-found (404). */
export function notFound(): never {
  const error = new Error("not found") as SignalError;
  error.digest = NOT_FOUND;
  throw error;
}

/** Interrompe a renderização e redireciona (307 no servidor). */
export function redirect(url: Href, status: 301 | 302 | 303 | 307 | 308 = 307): never {
  const error = new Error(`redirect to ${url}`) as SignalError & { url: string; status: number };
  error.digest = `${REDIRECT};${status};${url}`;
  error.url = url;
  error.status = status;
  throw error;
}

export function isNotFoundError(error: unknown): boolean {
  return (error as SignalError | null)?.digest === NOT_FOUND;
}

export function redirectTarget(error: unknown): { url: string; status: number } | null {
  const digest = (error as SignalError | null)?.digest;
  if (typeof digest !== "string" || !digest.startsWith(`${REDIRECT};`)) return null;
  const [, status, ...url] = digest.split(";");
  return { status: Number(status), url: url.join(";") };
}

const FORBIDDEN = "OXACT_HTTP_ACCESS;403";
const UNAUTHORIZED = "OXACT_HTTP_ACCESS;401";

/** Interrompe a renderização e mostra `forbidden.tsx` (403). */
export function forbidden(): never {
  const error = new Error("forbidden") as SignalError;
  error.digest = FORBIDDEN;
  throw error;
}

/** Interrompe a renderização e mostra `unauthorized.tsx` (401). */
export function unauthorized(): never {
  const error = new Error("unauthorized") as SignalError;
  error.digest = UNAUTHORIZED;
  throw error;
}

/** 401 ou 403 se o erro veio de `unauthorized()` ou `forbidden()`. */
export function accessStatus(error: unknown): 401 | 403 | null {
  const digest = (error as SignalError | null)?.digest;
  if (digest === FORBIDDEN) return 403;
  if (digest === UNAUTHORIZED) return 401;
  return null;
}

/** Sinal do framework (não é um erro de verdade): notFound, redirect, forbidden… */
export function isRouteSignal(error: unknown): boolean {
  return isNotFoundError(error) || redirectTarget(error) !== null || accessStatus(error) !== null;
}
