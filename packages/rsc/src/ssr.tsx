// Ambiente `ssr` do modo RSC (ADR-0014): lê o Flight que o grafo `rsc` acabou
// de gerar, no mesmo isolate, e escreve o HTML com a build de strings do
// React (ADR-0011). O Flight segue inline no HTML, em `<script>` com o nonce
// da CSP, para a hidratação não precisar de uma segunda requisição.
//
// Página sem nenhum Client Component não leva JS: nem o runtime do cliente
// nem o Flight inline. A decisão sai do próprio Flight (`usesClient`).

import type { RouteTable, ServerModule } from "@oxact/router";
import type { RscBody, RscHost, RscHtmlOptions, RscRenderer, RscRequest } from "@oxact/server/rsc-types";
import { createFromReadableStream } from "@vitejs/plugin-rsc/ssr";
import { type ReactNode, use } from "react";
import { renderToPipeableStream } from "react-dom/server.bun";

/** O que o entry do grafo rsc exporta (`entry.rsc.tsx`). */
export interface RscModule {
  routes: RouteTable<ServerModule>;
  render(request: RscRequest): { stream: ReadableStream<Uint8Array>; usesClient(): boolean };
}

const BODY_END = "</body></html>";
const MODULE_PRELOAD = /<link rel="modulepreload"[^>]*>/g;

/** Texto como literal JS seguro dentro de <script> (U+2028/2029 valem desde o ES2019). */
function scriptLiteral(text: string): string {
  return JSON.stringify(text).replace(/</g, "\\u003c");
}

function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

type Listener = () => void;

/**
 * Destino no formato de um Writable do Node, como o React espera. A cada
 * `flush` envia o HTML acumulado e, atrás dele, o Flight que já chegou. O
 * `</body></html>` final espera o fim do Flight. Enquanto não se sabe se a
 * página precisa de JS, o Flight fica guardado; se no fim nenhum Client
 * Component apareceu, ele é descartado.
 */
class InlineDestination {
  #host: RscHost;
  #id: number;
  #done: () => void;
  #fail: (error: unknown) => void;
  #options: RscHtmlOptions;
  #usesClient: () => boolean;
  #text = "";
  #flight: string[] = [];
  #flightDone: Promise<void>;
  #tail = "";
  /** `true`: vai JS (bootstrap enviado); `false`: não vai; `null`: ainda não se sabe. */
  #hydrate: boolean | null;
  #booted = false;
  #shellSent = false;
  #pending: Promise<boolean> | null = null;
  #open = true;
  #settled = false;
  #listeners = new Map<string, Listener[]>();
  #nonce: string;

  constructor(
    host: RscHost,
    id: number,
    done: () => void,
    fail: (error: unknown) => void,
    options: RscHtmlOptions,
    inline: ReadableStream<Uint8Array> | undefined,
    usesClient: () => boolean,
  ) {
    this.#host = host;
    this.#id = id;
    this.#done = done;
    this.#fail = fail;
    this.#options = options;
    this.#usesClient = usesClient;
    this.#hydrate = options.hydrate;
    this.#nonce = options.nonce ? ` nonce="${attr(options.nonce)}"` : "";
    this.#flightDone = inline ? this.#readFlight(inline) : Promise.resolve();
  }

  async #readFlight(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // Flight é texto (UTF-8); linhas binárias (typed arrays) não são
        // suportadas no payload inline (ADR-0014).
        if (this.#hydrate !== false) this.#flight.push(decoder.decode(value, { stream: true }));
      }
      const rest = decoder.decode();
      if (rest && this.#hydrate !== false) this.#flight.push(rest);
    } catch {
      // Erro no Flight: o HTML já recebeu o mesmo erro pelo outro ramo.
    }
  }

  /** O bootstrap: estado inicial e o entry do cliente. */
  #bootstrap(): string {
    this.#booted = true;
    const { bootstrapScript, bootstrapModules } = this.#options;
    let out = bootstrapScript ? `<script${this.#nonce}>${bootstrapScript}</script>` : "";
    for (const src of bootstrapModules) out += `<script type="module" src="${attr(src)}" async=""${this.#nonce}></script>`;
    return out;
  }

  #scripts(): string {
    if (this.#hydrate === null && this.#usesClient()) this.#hydrate = true;
    if (this.#hydrate !== true) return "";
    let out = this.#booted ? "" : this.#bootstrap();
    if (this.#flight.length > 0) {
      const text = this.#flight.join("");
      this.#flight = [];
      out += `<script${this.#nonce}>(self.__rr_flight||=[]).push(${scriptLiteral(text)})</script>`;
    }
    return out;
  }

  write(data: string | Uint8Array): boolean {
    if (!this.#open) return false;
    this.#text += typeof data === "string" ? data : new TextDecoder().decode(data);
    return true;
  }

  flush(): void {
    let html = this.#text;
    this.#text = "";
    if (!this.#shellSent) {
      this.#shellSent = true;
      // O shell (com o <head>) saiu sem nenhum Client Component: os
      // `modulepreload` que o plugin-rsc pôs para a fronteira de rota do
      // framework não servem (a página não leva JS, salvo um Client Component
      // que apareça depois, dentro de um Suspense).
      if (this.#hydrate === false || (this.#hydrate === null && !this.#usesClient())) {
        html = html.replace(MODULE_PRELOAD, "");
      }
    }
    if (html.endsWith(BODY_END)) {
      html = html.slice(0, -BODY_END.length);
      this.#tail = BODY_END;
    }
    const out = html + this.#scripts();
    if (out) this.#send(out);
  }

  end(): void {
    this.flush();
    this.#flightDone.then(() => {
      // Nenhum Client Component até o fim: a página fica sem JS.
      if (this.#hydrate === null && !this.#usesClient()) this.#hydrate = false;
      this.#send(this.#scripts() + this.#tail);
      if (this.#pending) this.#pending.then(() => this.#settle(null), (error) => this.#settle(error));
      else this.#settle(null);
    });
  }

  destroy(error?: unknown): void {
    this.#open = false;
    this.#settle(error ?? new Error("render destruído"));
  }

  on(event: string, listener: Listener): this {
    const list = this.#listeners.get(event);
    if (list) list.push(listener);
    else this.#listeners.set(event, [listener]);
    return this;
  }

  #emit(event: string) {
    for (const listener of this.#listeners.get(event) ?? []) listener();
  }

  /** Envios em ordem; com o cliente lento, esperam o buffer do Rust. */
  #send(chunk: string) {
    if (!chunk || !this.#open) return;
    const host = this.#host;
    const id = this.#id;
    if (this.#pending) {
      this.#watch(this.#pending.then((ok) => ok && host.chunk(id, chunk)));
      return;
    }
    const sent = host.chunk(id, chunk);
    if (sent === true) return;
    if (sent === false) this.#close();
    else this.#watch(sent);
  }

  #watch(link: Promise<boolean>) {
    this.#pending = link;
    link.then(
      (ok) => {
        if (this.#pending === link) this.#pending = null;
        if (!ok) this.#close();
        else this.#emit("drain");
      },
      (error: unknown) => {
        this.#open = false;
        this.#settle(error);
      },
    );
  }

  #close() {
    if (!this.#open) return;
    this.#open = false;
    queueMicrotask(() => this.#emit("close"));
  }

  #settle(error: unknown) {
    if (this.#settled) return;
    this.#settled = true;
    if (error === null) this.#done();
    else this.#fail(error);
  }
}

/** Os dígitos dos erros que o grafo rsc já registrou (ver `entry.rsc.tsx`). */
const FLIGHT_DIGEST = /^[0-9a-f]{12}$/;

export function createRscRenderer(rsc: RscModule): RscRenderer {
  return {
    routes: rsc.routes,

    html(options) {
      const { stream, usesClient } = rsc.render(options);
      // Sem hidratação explícita, não duplique nem decodifique o Flight inline.
      const [forHtml, forInline] = options.hydrate === false ? [stream] : stream.tee();
      let payload: Promise<{ root: ReactNode }> | undefined;
      function Root() {
        payload ??= createFromReadableStream<{ root: ReactNode }>(forHtml, { nonce: options.nonce });
        return use(payload).root;
      }
      const { signal } = options;
      return new Promise<RscBody>((resolve, reject) => {
        const { pipe, abort } = renderToPipeableStream(options.wrap(<Root />), {
          nonce: options.nonce,
          // Montado pelo Rust no formato do React (forms.rs), sem Flight.
          formState: (options.formState ?? null) as never,
          onError(error) {
            // Já registrado no grafo rsc, com o mesmo digest.
            const digest = (error as { digest?: unknown } | null)?.digest;
            if (typeof digest === "string" && FLIGHT_DIGEST.test(digest)) return;
            options.onError(error);
          },
          onShellReady() {
            resolve({
              pipe(host, id, done, fail) {
                pipe(new InlineDestination(host, id, done, fail, options, forInline, usesClient) as never);
              },
              cancel(reason) {
                abort(reason);
                forInline?.cancel(reason).catch(() => {});
              },
            });
          },
          onShellError(error) {
            forInline?.cancel(error).catch(() => {});
            reject(error);
          },
        });
        if (signal.aborted) abort(signal.reason);
        else signal.addEventListener("abort", () => abort(signal.reason), { once: true });
      });
    },

    flight(request) {
      const { stream } = rsc.render(request);
      return {
        pipe(host, id, done, fail) {
          const reader = stream.getReader();
          const pump = async () => {
            for (;;) {
              const { done: finished, value } = await reader.read();
              if (finished) return done();
              const sent = host.chunk(id, value);
              if ((sent === true ? true : await sent) === false) {
                await reader.cancel();
                return done();
              }
            }
          };
          pump().catch(fail);
        },
        cancel(reason) {
          stream.cancel(reason).catch(() => {});
        },
      };
    },
  };
}

/**
 * A tabela que o SSR usa: rotas, loaders, route handlers e proxy do grafo
 * ssr; layouts, páginas e páginas especiais do grafo rsc. As duas saem da
 * mesma varredura de `app/`, na mesma ordem.
 */
export function mergeRoutes(ssr: RouteTable<ServerModule>, rsc: RouteTable<ServerModule>): RouteTable<ServerModule> {
  if (ssr.routes.length !== rsc.routes.length) throw new Error("oxact: tabelas de rotas rsc e ssr divergem");
  return {
    ...ssr,
    routes: ssr.routes.map((route, index) => {
      const other = rsc.routes[index];
      if (other.path !== route.path) throw new Error(`oxact: rota ${route.path} fora de ordem na tabela rsc`);
      // Slots: os componentes vêm do grafo rsc; o `page.server` de cada página, deste.
      const levels = other.levels.map((level, i) => {
        const own = route.levels[i]?.slots;
        if (!level.slots || !own) return level;
        const slots = Object.fromEntries(
          Object.entries(level.slots).map(([name, slot]) => {
            const server = own[name];
            const merge = (list: typeof slot.routes, from: typeof slot.routes | undefined) =>
              list.map((entry, j) => ({ ...entry, server: from?.[j]?.server }));
            return [name, { ...slot, routes: merge(slot.routes, server?.routes), intercepts: merge(slot.intercepts, server?.intercepts) }];
          }),
        );
        return { ...level, slots };
      });
      return { ...route, levels, page: other.page };
    }),
    rootLayout: rsc.rootLayout,
    notFound: rsc.notFound,
    globalError: rsc.globalError,
    forbidden: rsc.forbidden,
    unauthorized: rsc.unauthorized,
  };
}
