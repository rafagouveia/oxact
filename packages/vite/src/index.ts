// Plugin do Vite do oxact.
//
// - Lê `app/` e gera a tabela de rotas e os entries de cliente e servidor.
// - Build: bundle de servidor em um único ESM, sem Node, para o V8 embutido,
//   com o manifest do cliente embutido.
// - Dev (ADR-0004): expõe ao runtime Rust o module runner e um endpoint de
//   "invoke" por onde o isolate busca módulos, descobre o que mudou e pede o
//   CSS de cada rota.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { EnvironmentModuleNode, Plugin, PluginOption, ViteDevServer } from "vite";
import { generateRoutesModule, ROUTE_FILE, scanApp } from "./routes.ts";
import { EMPTY_CONFIG, findConfigFile, hasRoutingRules, i18nRuntime, type LoadedConfig, loadConfig } from "./config.ts";
import { isUseServerModule, transformUseServer } from "./use-server.ts";
import { transformUseCache } from "./use-cache.ts";
import { NODE_SHIMS_PLUGIN, nodeShimHooks, TESTED_REACT_DOM } from "./node-shims.ts";
import type { AssetOptions } from "./assets/options.ts";
import { ASSETS_ID, assetPlugins, RUNTIME_CONFIG_ID } from "./assets/plugin.ts";
import { findUseServer, rscFile, rscPlugins } from "./rsc.ts";
import { typedRoutesPlugin } from "./typed-routes.ts";
import { devtoolsPlugin } from "./devtools.ts";
import { CRON_ID, generateCronModule, isCronFile, scanCron } from "./cron.ts";

export type { AssetOptions, BudgetOptions, ImageOptions, RemotePattern } from "./assets/options.ts";

const require = createRequire(import.meta.url);

const ROUTES_ID = "virtual:oxact/routes";
const SERVER_ENTRY_ID = "virtual:oxact/entry-server";
const CLIENT_ENTRY_ID = "virtual:oxact/entry-client";
const MANIFEST_ID = "virtual:oxact/client-manifest";
/** Modo RSC: importa os módulos "use server" de `app/` no grafo ssr. */
const ACTIONS_ID = "virtual:oxact/actions";
/** i18n (Fase 15): `globalThis.__OXACT_I18N__`, antes de qualquer rota. */
const I18N_ID = "virtual:oxact/i18n";
const ALIASES: Record<string, string> = {
  "/@oxact/entry-server": SERVER_ENTRY_ID,
  "/@oxact/entry-client": CLIENT_ENTRY_ID,
};
const VIRTUAL = new Set([ROUTES_ID, SERVER_ENTRY_ID, CLIENT_ENTRY_ID, MANIFEST_ID, ACTIONS_ID, I18N_ID, CRON_ID]);

/** Diretiva "use server" no topo do módulo (o formato do ADR-0003). */
const USE_SERVER_DIRECTIVE = /(["'])use server\1;?/;
/** "use server" dentro de uma função: Server Function em Flight, que o oxact não aceita. */
const INLINE_USE_SERVER = /[{;]\s*(["'])use server\1/;

/** Dependências CJS pré-empacotadas para o SSR em dev (o V8 não tem `require`). */
const SSR_OPTIMIZED_DEPS = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "react-dom/server.bun",
];

/**
 * Pré-empacotadas juntas no cliente, logo na primeira rodada: se o Vite as
 * descobrir aos poucos, recarrega a página e por um instante existem duas
 * cópias do React.
 */
const CLIENT_OPTIMIZED_DEPS = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "react-dom/client",
  "@oxact/router",
  "@oxact/client",
  "@oxact/client/start",
  "@oxact/client/actions",
  "@oxact/client/image",
  "@oxact/client/script",
];

/**
 * Pacotes `@oxact/*` ligados a um clone do framework (`create-oxact
 * --local`) ficam fora de `node_modules`, e o Vite não pré-empacota todos
 * (avisa "Cannot optimize dependency" para `@oxact/client/start`). Nesse
 * caso todos ficam como código-fonte, pelo mesmo caminho; o React continua
 * pré-empacotado.
 */
function clientDeps(root: string): string[] {
  try {
    const require = createRequire(resolve(root, "package.json"));
    const real = realpathSync(require.resolve("@oxact/client"));
    if (!real.split(/[\\/]/).includes("node_modules")) {
      return CLIENT_OPTIMIZED_DEPS.filter((dep) => !dep.startsWith("@oxact/"));
    }
  } catch {
    // Sem @oxact/client instalado: segue a lista padrão.
  }
  return CLIENT_OPTIMIZED_DEPS;
}

const CSS_REQUEST = /\.(css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;
const NOT_STYLESHEET = /[?&](inline|url|raw)\b/;

type InvokeMessage =
  | { kind: "vite"; payload: unknown; env?: string }
  | { kind: "changes"; since: number }
  | { kind: "css"; files: string[] };

export type { OxactConfig } from "./config.ts";
export { defineConfig } from "./config.ts";

export interface OxactOptions extends AssetOptions {
  /** Pasta das rotas (padrão: `app`). */
  appDir?: string;
  /**
   * React Server Components (ADR-0014). Vence o `rsc` do `oxact.config.ts`.
   * Sem ele, o app é o SSR de sempre e nada do Flight entra no bundle.
   */
  rsc?: boolean;
  /** Gera `.oxact/routes.d.ts` com as rotas tipadas (padrão: sim). */
  typedRoutes?: boolean;
}

export function oxact(options: OxactOptions = {}): PluginOption[] {
  const devOrigin = process.env.OXACT_DEV_ORIGIN;
  let root = process.cwd();
  let appDir = resolve(root, options.appDir ?? "app");
  let command: "build" | "serve" = "serve";

  // `oxact.config.ts` avaliado (no build, uma vez; no dev, de novo a cada mudança).
  let loaded: Promise<LoadedConfig> | undefined;
  const config = () => (loaded ??= loadConfig(root));
  // Modo RSC: a decisão vem antes dos plugins (ela decide quais entram).
  const rscMode: Promise<boolean> =
    options.rsc !== undefined
      ? Promise.resolve(options.rsc)
      : config().then(
          (result) => result.config.rsc === true,
          () => false,
        );
  let rsc = false;

  // Arquivos alterados, em ordem, para os isolates invalidarem só o necessário.
  let version = 0;
  const changes: { version: number; file: string }[] = [];
  const recordChange = (file: string) => {
    changes.push({ version: ++version, file });
    if (changes.length > 1000) changes.splice(0, changes.length - 1000);
  };

  const main: Plugin = {
    name: "oxact",

    async config(userConfig, env) {
      const appRoot = resolve(userConfig.root ?? process.cwd());
      rsc = await rscMode;
      const define: Record<string, string> = {};
      if (env.command === "build") {
        define["process.env.NODE_ENV"] = JSON.stringify("production");
        if (!env.isSsrBuild) {
          const { config: resolved } = await config();
          define.__OXACT_HAS_I18N__ = JSON.stringify(Boolean(resolved.i18n));
          if (!rsc) {
            const app = scanApp(resolve(appRoot, options.appDir ?? "app"));
            define.__OXACT_HAS_SLOTS__ = JSON.stringify(app.slots.length > 0);
          }
        }
      }
      if (rsc) {
        // Os ambientes e as saídas são do plugin-rsc (rsc.ts); aqui só o comum.
        return {
          define,
          ssr: {
            noExternal: true,
            target: "webworker",
            optimizeDeps: {
              include: SSR_OPTIMIZED_DEPS,
              rolldownOptions: { plugins: [{ name: NODE_SHIMS_PLUGIN, ...nodeShimHooks }] },
            },
          },
          resolve: { dedupe: ["react", "react-dom"] },
          optimizeDeps: { include: clientDeps(appRoot).filter((dep) => dep !== "@oxact/client/start") },
          server: devOrigin ? { origin: devOrigin } : undefined,
        };
      }
      return {
        define,
        ssr: {
          // O código de servidor roda no V8 embutido: nada fica externo.
          noExternal: true,
          target: "webworker",
          optimizeDeps: {
            include: SSR_OPTIMIZED_DEPS,
            // Em dev o React é pré-empacotado sem os plugins do Vite.
            rolldownOptions: { plugins: [{ name: NODE_SHIMS_PLUGIN, ...nodeShimHooks }] },
          },
        },
        // Uma cópia só do React, mesmo com pacotes linkados.
        resolve: { dedupe: ["react", "react-dom"] },
        optimizeDeps: { include: clientDeps(appRoot) },
        server: devOrigin ? { origin: devOrigin } : undefined,
        build: env.isSsrBuild
          ? {
              outDir: "dist/server",
              emptyOutDir: true,
              // Menor = snapshot menor e menos memória por isolate.
              minify: true,
              rolldownOptions: { input: SERVER_ENTRY_ID, output: { entryFileNames: "entry.js" } },
            }
          : {
              outDir: "dist/client",
              emptyOutDir: true,
              manifest: true,
              rolldownOptions: { input: { "entry-client": CLIENT_ENTRY_ID } },
            },
      };
    },

    configResolved(resolved) {
      root = resolved.root;
      warnUntestedReact(resolved.root, resolved.logger);
      appDir = resolve(root, options.appDir ?? "app");
      command = resolved.command;
    },

    async buildStart() {
      // Falha cedo (antes de empacotar) se a config tiver erro.
      if (command === "build") await config();
    },

    async generateBundle() {
      // `dist/server/oxact.json`: a config que o Rust aplica sem rodar JS.
      if (command !== "build" || this.environment.config.consumer !== "server") return;
      // Modo RSC: só o ambiente ssr (o do handler) leva a config.
      if (rsc && this.environment.name !== "ssr") return;
      const { config: resolved } = await config();
      this.emitFile({ type: "asset", fileName: "oxact.json", source: `${JSON.stringify(resolved, null, 2)}\n` });
    },

    resolveId(id) {
      const target = ALIASES[id] ?? id;
      if (VIRTUAL.has(target)) return `\0${target}`;
      return undefined;
    },

    async load(id) {
      if (!id.startsWith("\0")) return undefined;
      const target = id.slice(1);
      if (target === ROUTES_ID) {
        const server = this.environment.config.consumer === "server";
        const { config: resolved } = await config().catch(() => ({ config: EMPTY_CONFIG }));
        const part = !rsc || !server ? undefined : this.environment.name === "rsc" ? "components" : "server";
        return generateRoutesModule(scanApp(appDir), root, server, { serverFirst: hasRoutingRules(resolved), part });
      }
      if (target === I18N_ID) {
        const { config: resolved } = await config().catch(() => ({ config: EMPTY_CONFIG }));
        return i18nRuntime(resolved);
      }
      if (target === ACTIONS_ID) {
        // Modo RSC: as páginas não estão no grafo ssr, mas as actions estão.
        return findUseServer(appDir)
          .map((file) => `import ${JSON.stringify(file)};`)
          .join("\n");
      }
      if (target === SERVER_ENTRY_ID && rsc) {
        return [
          `import "${I18N_ID}";`,
          `import { createServerApp } from "@oxact/server";`,
          `import { createRscRenderer, mergeRoutes } from ${JSON.stringify(rscFile("ssr"))};`,
          `import routes from "${ROUTES_ID}";`,
          `import manifest from "${MANIFEST_ID}";`,
          `import assets from "${ASSETS_ID}";`,
          `import "${RUNTIME_CONFIG_ID}";`,
          `import "${ACTIONS_ID}";`,
          `import cron from "${CRON_ID}";`,
          // No build, um import estático do grafo rsc (o mesmo isolate).
          `const rsc = await import.meta.viteRsc.loadModule("rsc", "index");`,
          "createServerApp({ routes: mergeRoutes(routes, rsc.routes), manifest, assets, rsc: createRscRenderer(rsc), cron });",
        ].join("\n");
      }
      if (target === CLIENT_ENTRY_ID && rsc) {
        return [
          `import "@vitejs/plugin-react/preamble";`,
          `import "${RUNTIME_CONFIG_ID}";`,
          `import "${I18N_ID}";`,
          `import ${JSON.stringify(rscFile("entry.browser"))};`,
        ].join("\n");
      }
      if (target === SERVER_ENTRY_ID) {
        return [
          `import "${I18N_ID}";`,
          `import { createServerApp } from "@oxact/server";`,
          `import routes from "${ROUTES_ID}";`,
          `import manifest from "${MANIFEST_ID}";`,
          `import assets from "${ASSETS_ID}";`,
          `import "${RUNTIME_CONFIG_ID}";`,
          `import cron from "${CRON_ID}";`,
          "createServerApp({ routes, manifest, assets, cron });",
        ].join("\n");
      }
      if (target === CRON_ID) {
        return generateCronModule(scanCron(appDir), root, this.environment.config.consumer === "server");
      }
      if (target === CLIENT_ENTRY_ID) {
        return [
          // Preâmbulo do Fast Refresh: precisa rodar antes de qualquer componente.
          `import "@vitejs/plugin-react/preamble";`,
          `import "${RUNTIME_CONFIG_ID}";`,
          `import "${I18N_ID}";`,
          `import { startClient } from "@oxact/client/start";`,
          `import routes from "${ROUTES_ID}";`,
          "startClient({ routes });",
        ].join("\n");
      }
      if (target === MANIFEST_ID) {
        if (command !== "build") return "export default null;";
        // Modo RSC: a varredura do plugin-rsc (sem saída) vem antes do cliente.
        if (rsc && this.environment.config.build.write === false) return "export default {};";
        const file = resolve(root, "dist/client/.vite/manifest.json");
        if (!existsSync(file)) {
          this.error("manifest do cliente não encontrado: rode `vite build` antes de `vite build --ssr`");
        }
        return `export default ${readFileSync(file, "utf8")};`;
      }
      return undefined;
    },

    transform(source, id) {
      if (id.startsWith("\0") || id.includes("/node_modules/")) return undefined;
      const file = relative(root, id.split("?")[0]).split("\\").join("/");
      // "use cache" (Fase 15): o corpo vira uma chamada ao runtime de cache.
      const cached = /\.[cm]?[jt]sx?$/.test(id.split("?")[0]) ? transformUseCache(source, file, { rsc }) : null;
      const code = cached ?? source;
      if (rsc && INLINE_USE_SERVER.test(code) && code.includes("use server")) {
        // Server Function em Flight: o servidor teria de desserializar o que o
        // navegador manda (ADR-0014). Actions vivem em módulos "use server".
        this.error(`${file}: "use server" dentro de função não é suportado; crie a action num módulo "use server" (ADR-0003)`);
      }
      if (!isUseServerModule(code)) return cached === null ? undefined : { code, map: null };
      const server = this.environment.config.consumer === "server";
      const out = transformUseServer(code, file, server);
      // Modo RSC: a diretiva sai antes do plugin-rsc vê-la; o módulo segue no
      // modelo do ADR-0003 (registro no servidor, stubs JSON no cliente).
      return { code: rsc && server ? out.replace(USE_SERVER_DIRECTIVE, "") : out, map: null };
    },

    hotUpdate({ file }) {
      if (this.environment.name === "ssr" || this.environment.name === "rsc") recordChange(file);
    },

    configureServer(server) {
      // Criar ou remover uma rota muda a tabela: recarrega tudo.
      const onRouteFileChange = (file: string) => {
        if (isCronFile(appDir, file)) {
          // Tarefa nova ou removida: o módulo das tarefas muda (o agendador
          // do Rust lê a lista na partida).
          for (const environment of Object.values(server.environments)) {
            const module = environment.moduleGraph.getModuleById(`\0${CRON_ID}`);
            if (module) environment.moduleGraph.invalidateModule(module);
          }
          recordChange(`\0${CRON_ID}`);
        }
        if (!isInside(appDir, file) || !ROUTE_FILE.test(basename(file))) return;
        onRouteTableChange();
      };
      const onRouteTableChange = () => {
        for (const environment of Object.values(server.environments)) {
          for (const id of [ROUTES_ID, I18N_ID]) {
            const module = environment.moduleGraph.getModuleById(`\0${id}`);
            if (module) environment.moduleGraph.invalidateModule(module);
          }
        }
        recordChange(`\0${ROUTES_ID}`);
        recordChange(`\0${I18N_ID}`);
        server.ws.send({ type: "full-reload" });
      };
      server.watcher.on("add", onRouteFileChange);
      server.watcher.on("unlink", onRouteFileChange);

      // Arquivos de public/ são lidos do disco pelo Rust a cada requisição:
      // basta recarregar a página quando um deles muda.
      const publicDir = server.config.publicDir;
      const onPublicChange = (file: string) => {
        if (publicDir && isInside(publicDir, file)) server.ws.send({ type: "full-reload" });
      };
      for (const event of ["add", "change", "unlink"] as const) server.watcher.on(event, onPublicChange);

      // A config é avaliada de novo quando ela (ou algo que ela importa) muda.
      const configFiles = new Set<string>();
      const watchConfig = (result: LoadedConfig) => {
        for (const file of result.dependencies) {
          if (!configFiles.has(file)) {
            configFiles.add(file);
            server.watcher.add(file);
          }
        }
      };
      void config().then(watchConfig, (error: unknown) => server.config.logger.error(String(error)));
      const onConfigChange = (file: string) => {
        const created = file === findConfigFile(root) && !configFiles.has(file);
        if (!configFiles.has(file) && !created) return;
        loaded = undefined;
        config().then(
          (result) => {
            watchConfig(result);
            server.config.logger.info("[oxact] oxact.config recarregado");
          },
          (error: unknown) => server.config.logger.error(String(error)),
        );
        // Regras de rota mudam a tabela do cliente (`serverFirst`).
        onRouteTableChange();
      };
      for (const event of ["add", "change", "unlink"] as const) server.watcher.on(event, onConfigChange);
      server.middlewares.use("/__oxact/config", (_req, res) => {
        config().then(
          (result) => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(result.config));
          },
          (error: unknown) => {
            res.statusCode = 500;
            res.end(error instanceof Error ? error.message : String(error));
          },
        );
      });

      server.middlewares.use("/__oxact/module-runner.js", (_req, res) => {
        void serveModuleRunner(res);
      });
      server.middlewares.use("/__oxact/invoke", (req, res) => {
        void handleInvoke(server, req, res, {
          changesSince(since) {
            const files = new Set<string>();
            for (const change of changes) if (change.version > since) files.add(change.file);
            return { version, files: [...files] };
          },
          css: (files) => collectCss(server, root, files),
        });
      });
    },
  };

  // Antes do Vite: senão ele trata `util`, `stream`... como externos do Node.
  const nodeShims: Plugin = {
    // Com o hash dos patches no nome: o Vite usa os nomes dos plugins no hash do
    // cache de deps, então atualizar os patches refaz `node_modules/.vite`.
    name: NODE_SHIMS_PLUGIN,
    enforce: "pre",
    // Só para o renderizador do React, só no servidor.
    resolveId(id, importer) {
      if (this.environment?.config.consumer !== "server") return undefined;
      // Modo RSC: o AsyncLocalStorage do Flight tem shim próprio (rsc.ts).
      if (rsc && (id === "node:async_hooks" || id === "async_hooks")) return undefined;
      return nodeShimHooks.resolveId(id, importer);
    },
    load: (id) => nodeShimHooks.load(id),
    transform: (code, id) => nodeShimHooks.transform(code, id),
  };

  // Opções de assets: as do plugin e as do `oxact.config.ts` convergem em
  // `resolveAssetOptions` (assets/options.ts).
  const assets = assetPlugins(options, options.appDir, () => rsc, async () => {
    const { config: file } = await config();
    return { images: file.images, ...file.assets };
  });
  const routeTypesI18n = () => config().then((result) => result.config.i18n);
  const extra = [
    devtoolsPlugin(),
    ...(options.typedRoutes === false ? [] : [typedRoutesPlugin({ appDir: options.appDir, i18n: routeTypesI18n })]),
  ];
  // Modo RSC: o plugin-rsc e a cola do oxact, depois do plugin principal
  // (o "use server" do oxact roda antes do dele).
  const rscOptional: Promise<PluginOption[]> = rscMode.then((on) =>
    on ? rscPlugins({ rsc: rscFile("entry.rsc"), ssr: SERVER_ENTRY_ID, client: CLIENT_ENTRY_ID }, () => root) : [],
  );
  return [nodeShims, ...assets, main, ...extra, rscOptional];
}

/** Avisa se o react-dom instalado não é a versão testada com os shims (ADR-0008). */
function warnUntestedReact(root: string, logger: { warn(message: string): void }) {
  let version: string;
  try {
    version = createRequire(resolve(root, "package.json"))("react-dom/package.json").version;
  } catch {
    return;
  }
  if (!version.startsWith(`${TESTED_REACT_DOM}.`)) {
    logger.warn(
      `[oxact] react-dom ${version} não foi testado com este oxact (testado: ${TESTED_REACT_DOM}.x). ` +
        "O build falha se algo incompatível aparecer; rode os testes do seu app.",
    );
  }
}

function isInside(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** CSS importado (direta ou indiretamente) pelos arquivos da rota, no grafo do SSR. */
function collectCss(server: ViteDevServer, root: string, files: string[]): string[] {
  const graph = server.environments.ssr.moduleGraph;
  const origin = server.config.server.origin ?? "";
  const urls = new Set<string>();
  const seen = new Set<EnvironmentModuleNode>();
  const visit = (module: EnvironmentModuleNode) => {
    if (seen.has(module)) return;
    seen.add(module);
    if (CSS_REQUEST.test(module.url) && !NOT_STYLESHEET.test(module.url)) {
      urls.add(`${origin}${module.url}${module.url.includes("?") ? "&" : "?"}direct`);
      // O CSS já vem com os `@import` resolvidos (ex.: `@import "tailwindcss"`):
      // descer neles listaria o mesmo conteúdo de novo, num segundo <link>.
      return;
    }
    for (const imported of module.importedModules) visit(imported);
  };
  for (const file of files) {
    for (const module of graph.getModulesByFile(resolve(root, file)) ?? []) visit(module);
  }
  return [...urls];
}

async function serveModuleRunner(res: ServerResponse) {
  const code = await readFile(require.resolve("vite/module-runner"), "utf8");
  res.setHeader("content-type", "text/javascript");
  res.end(code);
}

async function handleInvoke(
  server: ViteDevServer,
  req: IncomingMessage,
  res: ServerResponse,
  handlers: {
    changesSince(since: number): { version: number; files: string[] };
    css(files: string[]): string[];
  },
) {
  try {
    const message = JSON.parse(await readBody(req)) as InvokeMessage;
    let result: unknown;
    if (message.kind === "vite") {
      // `rsc` no modo RSC (ADR-0014): um module runner por grafo no isolate.
      const environment = server.environments[message.env === "rsc" ? "rsc" : "ssr"];
      if (!environment) throw new Error(`ambiente ${message.env} inexistente (o app está no modo RSC?)`);
      type Payload = Parameters<typeof environment.hot.handleInvoke>[0];
      result = await environment.hot.handleInvoke(message.payload as Payload);
    } else if (message.kind === "changes") {
      result = handlers.changesSince(message.since);
    } else {
      result = handlers.css(message.files);
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(result));
  } catch (error) {
    res.statusCode = 500;
    res.end(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}
