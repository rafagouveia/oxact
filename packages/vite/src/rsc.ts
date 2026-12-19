// React Server Components (ADR-0014), ligado com `rsc: true`.
//
// Três ambientes do Vite, como no `@vitejs/plugin-rsc`:
// - `rsc`: condição `react-server`; layouts e páginas viram Flight;
// - `ssr`: o handler de sempre (`createServerApp`), que lê o Flight e gera o
//   HTML com `react-dom/server.bun`;
// - `client`: só os componentes "use client" e o runtime do Flight.
//
// No build, `dist/ssr/index.js` (que importa `dist/rsc/index.js`) vira um ESM
// único, `dist/server/entry.js`: os dois grafos (duas cópias do React)
// convivem no mesmo isolate e entram juntos no snapshot do V8.
//
// Segurança: o servidor nunca desserializa Flight vindo do cliente. As funções
// que fariam isso no `react-server-dom` viram stubs que lançam, e o build
// falha se o corpo delas sobrar no bundle.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin, PluginOption } from "vite";
import { isUseServerModule } from "./use-server.ts";

const require = createRequire(import.meta.url);

/** Saem do servidor do Flight: nada vindo do cliente é desserializado. */
export const BLOCKED_DECODERS = ["decodeReply", "decodeReplyFromAsyncIterable", "decodeAction", "decodeFormState"];

/** Trechos que só existem no corpo dos decoders do servidor do Flight. */
export const DECODER_MARKERS = ["Cannot handle action key", "$ACTION_REF_", "$ACTION_ID_"];

const FLIGHT_SERVER = /react-server-dom-webpack-server\.edge\.(production|development)\.js$/;

/**
 * Anexado ao fim do servidor do Flight (CJS). Cada `exports.decodeX =
 * function` vira `void function` (expressão sem uso: o minificador a remove,
 * com o que só ela usava) e o export passa a ser um stub que lança. O
 * `setTimeout(fn, 0)` com que ele agenda trabalho vira o immediate da ponte
 * (ADR-0011: um timer espera o próximo milissegundo).
 */
export function patchFlightServer(code: string): string {
  let out = code;
  for (const name of BLOCKED_DECODERS) {
    const original = `exports.${name} = function`;
    if (out.split(original).length !== 2) {
      throw new Error(
        `oxact: ${name} não encontrado no servidor do Flight; versão do react-server-dom não testada (ADR-0014)`,
      );
    }
    out = out.replace(original, "void function");
  }
  const stubs = BLOCKED_DECODERS.map((name) => `exports.${name} = __oxact_blocked;`).join("\n");
  return `${out}
function __oxact_blocked() {
  throw new Error("oxact: o servidor não desserializa Flight vindo do cliente (ADR-0014)");
}
${stubs}
function setTimeout(fn, delay) {
  return delay ? globalThis.setTimeout(fn, delay) : globalThis.__oxact_host.setImmediate(fn);
}
`;
}

/** O patch para o pré-empacotamento de deps do dev (Rolldown, sem o Vite). */
const flightPatchPlugin = {
  name: "oxact:flight-patch",
  transform(code: string, id: string) {
    return FLIGHT_SERVER.test(id) ? { code: patchFlightServer(code), map: null } : undefined;
  },
};

/** Os `href` do CSS de Server Components (dev) com a origem do Vite. */
export function devCssOrigin(code: string, origin: string): string {
  return code.replace(/("css"\s*:\s*\[)([^\]]*)\]/g, (_all, head: string, list: string) =>
    `${head}${list.replace(/"\/(?!\/)/g, `"${origin}/`)}]`,
  );
}

/** Código dos decoders que sobrou num arquivo do bundle (`null`: nenhum). */
export function decoderLeftover(code: string): string | null {
  return DECODER_MARKERS.find((marker) => code.includes(marker)) ?? null;
}

/**
 * `AsyncLocalStorage` que o plugin-rsc injeta para o Flight (`React.cache`,
 * dicas de preload depois de um `await`): o `AsyncVariable` do runtime,
 * criado na primeira chamada, nunca durante o snapshot (o shim do ADR-0008).
 */
const ASYNC_HOOKS_SHIM = `export class AsyncLocalStorage {
  #variable;
  #get() { return (this.#variable ??= new globalThis.__oxact_host.asyncContext.Variable()); }
  run(store, fn, ...args) {
    const previous = this.#get().enter(store);
    try { return fn(...args); } finally { globalThis.__oxact_host.asyncContext.restore(previous); }
  }
  getStore() { return this.#variable?.get(); }
}
export default { AsyncLocalStorage };
`;
const ASYNC_HOOKS_ID = "\0oxact:rsc:async_hooks";

/** Dependências CJS pré-empacotadas para o grafo rsc em dev (o V8 não tem `require`). */
const RSC_OPTIMIZED_DEPS = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "@vitejs/plugin-rsc/vendor/react-server-dom/server.edge",
];

/** Módulos "use server" de `app/`: no ssr eles registram as actions. */
export function findUseServer(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...findUseServer(path));
    else if (/\.(tsx?|jsx?)$/.test(name) && isUseServerModule(readFileSync(path, "utf8"))) out.push(path);
  }
  return out;
}

export interface RscEntries {
  rsc: string;
  ssr: string;
  client: string;
}

/** Arquivo de um export do `@oxact/rsc` (resolvido a partir deste pacote). */
export function rscFile(subpath: string): string {
  return require.resolve(`@oxact/rsc/${subpath}`);
}

/**
 * Os plugins do modo RSC: o `@vitejs/plugin-rsc` e a cola do oxact
 * (ambientes, shims, patch do Flight, link do bundle de servidor).
 */
export async function rscPlugins(entries: RscEntries, getRoot: () => string): Promise<PluginOption[]> {
  const { default: rsc } = (await import(pathToFileURL(require.resolve("@vitejs/plugin-rsc")).href)) as {
    default: (options: Record<string, unknown>) => PluginOption[];
  };
  let command: "build" | "serve" = "serve";

  const shims: Plugin = {
    name: "oxact:rsc-shims",
    enforce: "pre",
    resolveId(id) {
      const env = this.environment?.name;
      if ((env === "rsc" || env === "ssr") && (id === "node:async_hooks" || id === "async_hooks")) return ASYNC_HOOKS_ID;
      return undefined;
    },
    load: (id) => (id === ASYNC_HOOKS_ID ? ASYNC_HOOKS_SHIM : undefined),
  };

  const glue: Plugin = {
    name: "oxact:rsc",
    config(_config, env) {
      command = env.command;
      return {
        environments: {
          rsc: {
            // O código de servidor roda no V8 embutido: nada fica externo, e
            // as deps pré-empacotadas em dev já trazem o NODE_ENV (sem `process`).
            resolve: { noExternal: true },
            keepProcessEnv: false,
            optimizeDeps: {
              include: RSC_OPTIMIZED_DEPS,
              // Em dev o Flight é pré-empacotado sem os plugins do Vite: o
              // mesmo patch dos decoders vale aqui.
              rolldownOptions: { plugins: [flightPatchPlugin] },
            },
            build: { outDir: "dist/rsc", emptyOutDir: true, minify: true },
          },
          ssr: {
            resolve: { noExternal: true },
            build: { outDir: "dist/ssr", emptyOutDir: true, minify: true },
          },
          client: {
            build: { outDir: "dist/client", emptyOutDir: true, manifest: true },
          },
        },
      };
    },
    configEnvironment(_name, config) {
      // O app não depende do plugin-rsc direto (vem pelo @oxact/vite):
      // as deps pré-empacotadas dele são resolvidas por aqui.
      if (config.optimizeDeps?.include) {
        config.optimizeDeps.include = config.optimizeDeps.include.map((entry) =>
          entry.startsWith("@vitejs/plugin-rsc") ? `@oxact/vite > ${entry}` : entry,
        );
      }
    },
    configResolved(config) {
      command = config.command;
    },
    transform: {
      order: "post",
      handler(code, id) {
        if (this.environment?.name !== "rsc") return undefined;
        if (FLIGHT_SERVER.test(id)) return { code: patchFlightServer(code), map: null };
        // Em dev o CSS dos Server Components vem do Vite, não do servidor
        // Rust: os links levam a origem dele (como o CSS do SSR de sempre).
        const origin = process.env.OXACT_DEV_ORIGIN;
        if (command === "serve" && origin && id.startsWith("\0virtual:vite-rsc/css?")) {
          return { code: devCssOrigin(code, origin), map: null };
        }
        return undefined;
      },
    },
    buildEnd() {
      if (this.environment?.name !== "rsc" || command !== "build") return;
      warnCachedWithClient(this, getRoot());
    },
    buildApp: {
      order: "post",
      async handler() {
        await linkServer(getRoot());
      },
    },
  };

  return [
    shims,
    glue,
    rsc({
      entries,
      // O HTTP é do Rust; em dev o Vite não serve páginas.
      serverHandler: false,
      // Server Functions em Flight não existem aqui: nada para cifrar.
      enableActionEncryption: false,
    }),
  ];
}

interface ModuleGraph {
  getModuleIds(): IterableIterator<string>;
  getModuleInfo(id: string): { code: string | null; importedIds: readonly string[] } | null;
  warn(message: string): void;
}

/**
 * Aviso de build: `<Cached>` no mesmo módulo que importa um Client Component.
 * No modo RSC o `<Cached>` só guarda subárvores de servidor (ADR-0014); em
 * dev o caso vira erro na renderização.
 */
function warnCachedWithClient(graph: ModuleGraph, root: string) {
  for (const id of graph.getModuleIds()) {
    // Só o código do app (o do framework fica fora da raiz, ou em node_modules).
    if (id.includes("/node_modules/") || id.startsWith("\0") || !id.startsWith(root + sep)) continue;
    const info = graph.getModuleInfo(id);
    if (!info?.code || !/\bCached\b/.test(info.code)) continue;
    const clients = info.importedIds.filter((imported) =>
      graph.getModuleInfo(imported)?.code?.includes("registerClientReference"),
    );
    if (clients.length === 0) continue;
    const rel = (file: string) => relative(root, file).split(sep).join("/");
    graph.warn(
      `${rel(id)}: <Cached> no mesmo módulo que importa Client Components (${clients.map(rel).join(", ")}). ` +
        "No modo RSC o <Cached> só guarda subárvores de servidor; um Client Component dentro dele sai sem cache.",
    );
  }
}

/** Arquivos `.js` de uma pasta do build. */
function jsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...jsFiles(path));
    else if (name.endsWith(".js")) out.push(path);
  }
  return out;
}

/**
 * Junta `dist/ssr/index.js` e o que ele importa (o grafo rsc) num ESM único,
 * no formato que o runtime já carrega e põe no snapshot.
 */
async function linkServer(root: string) {
  const input = resolve(root, "dist/ssr/index.js");
  if (!existsSync(input)) throw new Error("oxact: dist/ssr/index.js não foi gerado (modo RSC)");
  for (const file of jsFiles(resolve(root, "dist/rsc"))) {
    const leftover = decoderLeftover(readFileSync(file, "utf8"));
    if (leftover) {
      throw new Error(
        `oxact: código de um decoder do Flight sobrou em ${relative(root, file)} (${leftover}); o servidor não pode desserializar Flight (ADR-0014)`,
      );
    }
  }
  const viteRequire = createRequire(require.resolve("vite"));
  // O Rolldown que vem com o Vite (o @oxact/vite não depende dele direto).
  const { rolldown } = (await import(pathToFileURL(viteRequire.resolve("rolldown")).href)) as {
    rolldown(options: { input: string; platform: string; logLevel: string }): Promise<{
      generate(options: { format: string; codeSplitting: boolean; minify: boolean }): Promise<{ output: { code: string }[] }>;
      close(): Promise<void>;
    }>;
  };
  const bundle = await rolldown({ input, platform: "neutral", logLevel: "warn" });
  const { output } = await bundle.generate({ format: "esm", codeSplitting: false, minify: true });
  await bundle.close();
  const out = resolve(root, "dist/server");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "entry.js"), output[0].code);
  // A config que o Rust aplica sem rodar JS (gerada no ambiente ssr).
  const config = resolve(root, "dist/ssr/oxact.json");
  if (existsSync(config)) copyFileSync(config, join(out, "oxact.json"));
}
