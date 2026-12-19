// Peças do MCP do `oxact dev` que só o Vite tem:
// - `/__oxact/stack`: a stack de um erro de SSR com os arquivos e linhas
//   do código-fonte (source maps do Vite);
// - no navegador, `console.error`/`console.warn` e erros não tratados vão
//   para o servidor (`/_oxact/dev/log`), e o agente os lê pelo MCP.

import type { IncomingMessage } from "node:http";
import type { Plugin } from "vite";

const CLIENT_ENTRY = "\0virtual:oxact/entry-client";

/** Código que o entry do cliente ganha em dev (antes de tudo). */
export const BROWSER_LOG = `
if (typeof window !== "undefined" && !window.__oxact_dev_log) {
  window.__oxact_dev_log = true;
  const send = (level, message, stack) => {
    try {
      const body = JSON.stringify({ level, message: String(message).slice(0, 4000), stack: stack ? String(stack).slice(0, 8000) : undefined, url: location.href });
      if (!navigator.sendBeacon || !navigator.sendBeacon("/_oxact/dev/log", body)) {
        fetch("/_oxact/dev/log", { method: "POST", body, keepalive: true }).catch(() => {});
      }
    } catch {}
  };
  const text = (args) => args.map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(" ");
  for (const level of ["error", "warn"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      const error = args.find((a) => a instanceof Error);
      send(level, text(args), error && error.stack);
    };
  }
  addEventListener("error", (event) => send("error", event.message, event.error && event.error.stack));
  addEventListener("unhandledrejection", (event) => send("error", "unhandled rejection: " + (event.reason && event.reason.message || event.reason), event.reason && event.reason.stack));
}
`;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > 256 * 1024) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

export function devtoolsPlugin(): Plugin {
  return {
    name: "oxact:devtools",
    apply: "serve",
    transform(code, id) {
      if (id !== CLIENT_ENTRY || this.environment?.config.consumer === "server") return undefined;
      return { code: `${BROWSER_LOG}\n${code}`, map: null };
    },
    configureServer(server) {
      server.middlewares.use("/__oxact/stack", (req, res) => {
        readBody(req).then(
          (stack) => {
            // O V8 mostra o código do module runner como `(arquivo, <anonymous>:L:C)`.
            const normalized = stack.replace(/\(([^()]+?), <anonymous>:(\d+):(\d+)\)/g, "($1:$2:$3)");
            let mapped = normalized;
            try {
              mapped = server.ssrRewriteStacktrace(normalized);
            } catch {
              // Sem mapa para algum arquivo: devolve como veio.
            }
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end(mapped);
          },
          () => {
            res.statusCode = 400;
            res.end();
          },
        );
      });
    },
  };
}
