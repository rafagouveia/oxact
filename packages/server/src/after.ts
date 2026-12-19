// `after(fn)` no estilo de `next/server`: agenda trabalho para depois que a
// resposta terminou de ser enviada (log, analytics, aquecer um cache).
//
//   import { after } from "@oxact/server/after";
//   export async function loader() {
//     after(() => registrarVisita());   // não atrasa a página
//     return dados();
//   }
//
// Funciona na página (e nos layouts), no loader, em `generateMetadata`, em
// server actions, em route handlers e no proxy. Quem decide a hora é o Rust:
// o lote roda quando o último byte da resposta saiu (ou o cliente foi
// embora), com prazo próprio (10 s por padrão) e o JS síncrono limitado pelo
// mesmo watchdog das renderizações. Erros vão para o log e para o span da
// requisição (OpenTelemetry), nunca para a resposta, que já saiu.
//
// Chamar `after` não deixa a página dinâmica (o ISR continua). Dentro do
// callback, `headers()` e `cookies()` continuam valendo onde já valiam ao
// registrar (loader, route handler, proxy).

interface HostAfter {
  after(task: (() => unknown) | PromiseLike<unknown>): void;
}

function host(): HostAfter {
  const value = (globalThis as unknown as { __oxact_host?: HostAfter }).__oxact_host;
  if (!value || typeof value.after !== "function") {
    throw new Error("after() só funciona no servidor, durante uma requisição");
  }
  return value;
}

/** Roda `task` (função ou promise) depois que a resposta foi enviada. */
export function after(task: (() => unknown) | PromiseLike<unknown>): void {
  host().after(task);
}
