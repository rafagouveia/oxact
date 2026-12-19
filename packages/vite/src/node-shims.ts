// Módulos do Node que o renderizador de servidor do React
// (`react-dom/server.bun`, ADR-0011) importa. O V8 embutido não tem Node: estas
// versões mínimas cobrem só o que o React usa. Valem apenas para imports de
// dentro do react-dom; o código da aplicação continua sem APIs do Node.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";

export const NODE_SHIM_PREFIX = "\0oxact:node-shim:";

/**
 * Versões do react-dom com que os shims e o patch foram testados. Fora disso o
 * build avisa; se o arquivo do React mudar de um jeito que o patch não cobre,
 * o build falha (nunca um erro em produção).
 */
export const TESTED_REACT_DOM = "19.3";

/** Fontes dos shims, em `shims/` (as mesmas que o build nativo embute). */
const SHIMS_DIR = new URL("../shims/", import.meta.url);
const SHIM_NAMES = ["util", "crypto", "stream"] as const;
const SOURCES: Record<string, string> = Object.fromEntries(
  SHIM_NAMES.map((name) => [name, readFileSync(new URL(`${name}.js`, SHIMS_DIR), "utf8")]),
);

/**
 * O renderizador usa `Buffer.byteLength(texto, "utf8")` e `setTimeout(fn, 0)`.
 * Em vez de criar globais do Node (bibliotecas os usam para detectar Node), o
 * arquivo do React recebe versões locais (`shims/react-server-patch.js`).
 */
const REACT_PATCH = readFileSync(new URL("react-server-patch.js", SHIMS_DIR), "utf8");

/**
 * PPR (ADR-0017): o `prerender` do React ignora o `nonce` (o shell é o mesmo
 * para todas as respostas). O oxact passa um marcador que o Rust troca
 * pelo nonce de cada resposta: o prerender precisa repassá-lo aos scripts.
 */
const PRERENDER_NONCE = /(createRenderState\(\s*resources,\s*)void 0,/g;

export function patchPrerenderNonce(code: string): string {
  if (!code.includes("exports.prerender = function")) return code;
  const matches = code.match(PRERENDER_NONCE)?.length ?? 0;
  if (matches !== 1) {
    throw new Error(
      `oxact: o prerender do react-dom/server.bun mudou de forma (nonce do PPR). ` +
        `Esta versão do oxact foi testada com react-dom ${TESTED_REACT_DOM}.x (ADR-0017).`,
    );
  }
  return code.replace(PRERENDER_NONCE, "$1options ? options.nonce : void 0,");
}

export function patchReactServer(code: string): string {
  // No fim: declaração de função é içada, e o "use strict" do topo continua valendo.
  const body = patchPrerenderNonce(code)
    .replaceAll(/Buffer\.byteLength\(([^,()]+), "utf8"\)/g, "__oxact_byteLength($1)")
    .replaceAll("Bun.hash(", "__oxact_hash(");
  const leftover = /\b(Buffer|Bun\.|process\.(?!env\.NODE_ENV)|global\.|__dirname|require\.resolve)/.exec(body);
  if (leftover) {
    throw new Error(
      `oxact: o react-dom/server.bun usa \`${leftover[0]}\`, que o runtime não cobre. ` +
        `Esta versão do oxact foi testada com react-dom ${TESTED_REACT_DOM}.x (ADR-0011).`,
    );
  }
  return `${body}\n${REACT_PATCH}`;
}

/** Id virtual do shim para `id`, se for um módulo do Node coberto. */
export function nodeShimId(id: string): string | undefined {
  const name = id.startsWith("node:") ? id.slice(5) : id;
  return name in SOURCES ? NODE_SHIM_PREFIX + name : undefined;
}

export function nodeShimSource(id: string): string | undefined {
  return id.startsWith(NODE_SHIM_PREFIX) ? SOURCES[id.slice(NODE_SHIM_PREFIX.length)] : undefined;
}

const REACT_SERVER = /react-dom-server\.bun\.(production|development)\.js$/;

/** Hooks comuns ao plugin do Vite e ao pré-empacotamento de deps (dev). */
export const nodeShimHooks = {
  resolveId(id: string, importer: string | undefined): string | undefined {
    if (!importer?.includes("react-dom")) return undefined;
    const shim = nodeShimId(id);
    if (!shim && isBuiltin(id)) {
      throw new Error(
        `oxact: o react-dom importa o módulo do Node "${id}", que o runtime não cobre. ` +
          `Esta versão do oxact foi testada com react-dom ${TESTED_REACT_DOM}.x (ADR-0011).`,
      );
    }
    return shim;
  },
  load(id: string): string | undefined {
    return nodeShimSource(id);
  },
  transform(code: string, id: string): { code: string; map: null } | undefined {
    if (!REACT_SERVER.test(id)) return undefined;
    return { code: patchReactServer(code), map: null };
  },
};

/**
 * Nome do plugin dos shims no pré-empacotamento do dev. O Vite só refaz o
 * cache de deps (`node_modules/.vite`) quando a config muda — e os patches do
 * React vivem neste arquivo e em `shims/`, não na config. Com o hash deles no
 * nome, atualizar o oxact (ex.: o patch do nonce do PPR) invalida o cache.
 */
export const NODE_SHIMS_PLUGIN = `oxact:node-shims-${createHash("sha256")
  .update(readFileSync(new URL(import.meta.url)))
  .update(REACT_PATCH)
  .update(Object.values(SOURCES).join("\0"))
  .digest("hex")
  .slice(0, 12)}`;
