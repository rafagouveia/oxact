// Dev mode: loads application modules from Vite through a ModuleRunner that
// runs inside this isolate (ADR-0004). After a file change, only the changed
// module and its importers are re-evaluated; React itself stays loaded.

import { ESModulesEvaluator, ModuleRunner } from "oxact:module-runner";

const host = globalThis.__oxact_host;
const devHost = globalThis.__oxact_dev_host;

async function call(message) {
  return JSON.parse(await devHost.invoke(JSON.stringify(message)));
}

/** Um ModuleRunner por ambiente do Vite: `ssr` e, no modo RSC (ADR-0014), `rsc`. */
function createRunner(env) {
  return new ModuleRunner(
    {
      transport: { invoke: (payload) => call({ kind: "vite", env, payload }) },
      hmr: false,
      sourcemapInterceptor: false,
    },
    new ESModulesEvaluator(),
  );
}

export async function start({ entry }) {
  const runner = createRunner("ssr");
  const runners = new Map([["ssr", runner]]);
  // `import.meta.viteRsc.loadModule("rsc", ...)` do entry de servidor: o
  // grafo rsc (React com a condição react-server) no mesmo isolate.
  globalThis.__VITE_ENVIRONMENT_RUNNER_IMPORT__ = (env, id) => {
    let other = runners.get(env);
    if (!other) runners.set(env, (other = createRunner(env)));
    return other.import(id);
  };

  function invalidate(modules, node, seen) {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    modules.invalidateModule(node);
    for (const importerId of node.importers) {
      const importer = modules.getModuleById(importerId);
      if (importer) invalidate(modules, importer, seen);
    }
  }

  let version = 0;
  async function sync() {
    const changes = await call({ kind: "changes", since: version });
    version = changes.version;
    let otherChanged = false;
    for (const [env, current] of runners) {
      const modules = current.evaluatedModules;
      const seen = new Set();
      for (const file of changes.files) {
        for (const node of modules.getModulesByFile(file) ?? []) {
          invalidate(modules, node, seen);
        }
        // Módulos virtuais (ex.: a tabela de rotas) vêm pelo id.
        const byId = modules.getModuleById(file);
        if (byId) invalidate(modules, byId, seen);
      }
      if (env !== "ssr" && seen.size > 0) otherChanged = true;
    }
    // O entry de servidor guarda o módulo do outro grafo: avaliá-lo de novo
    // pega a versão nova.
    if (otherChanged) {
      const modules = runner.evaluatedModules;
      const node = modules.getModuleByUrl?.(entry) ?? modules.getModuleById(entry);
      if (node) invalidate(modules, node, new Set());
    }
  }

  async function load() {
    await sync();
    // Cached unless invalidated; re-evaluating the entry calls defineServer()
    // again, which replaces globalThis.__oxact_handler.
    await runner.import(entry);
  }

  // Usado pelo @oxact/server para pedir o CSS de cada rota ao Vite.
  globalThis.__oxact_dev = Object.freeze({
    css: (files) => call({ kind: "css", files }),
  });

  await load();

  // Same request scope as production (after(), spans): see bootstrap.js.
  globalThis.__oxact_render = (id, input, body, headers) =>
    host.withScope(id, () => render(id, input, body, headers));
  globalThis.__oxact_invoke = (id, name, payload) =>
    host.withScope(id, () => invoke(id, name, payload));

  async function render(id, input, body, headers) {
    try {
      await load();
    } catch (error) {
      host.end(id, error?.stack ?? String(error));
      return;
    }
    // Input arrives as JSON text (see bootstrap.js).
    const parsed = JSON.parse(input);
    if (headers !== undefined) parsed.headers = headers;
    return globalThis.__oxact_handler(id, parsed, body);
  }

  async function invoke(id, name, payload) {
    try {
      await load();
    } catch (error) {
      host.end(id, error?.stack ?? String(error));
      return;
    }
    const handler = globalThis.__oxact_invoke_handler;
    if (typeof handler !== "function") {
      host.end(id, `no invoke handler registered (called ${name})`);
      return;
    }
    return handler(id, name, JSON.parse(payload));
  }
}
