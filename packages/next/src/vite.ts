// `nextCompat()`: plugin do Vite para apps que ainda importam `next/*`.
//
//   plugins: [nextCompat(), react(), oxact()]
//
// - Resolve `next/link`, `next/navigation`, `next/image`... para a camada
//   `@oxact/next` (também nas dependências, que o codemod não reescreve).
// - Falha o build, com a sugestão, no que não é suportado (`next/og`,
//   `next/head`, `useServerInsertedHTML`...).
// - Converte `next/font/google` e `next/font/local` em `googleFont`/`localFont`
//   (o plugin de fontes do oxact faz o resto no build).
// - `process.env.NEXT_PUBLIC_*` e o `env` do `next.config` viram constantes no
//   build, como no Next. `server-only` vira um módulo vazio no servidor e um
//   erro no bundle do navegador.

import { existsSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { loadEnv, parseAst, type Plugin } from "vite";
import { NEXT_MODULES } from "./compat.ts";
import { applyEdits, nextImports, type Node, position, transformFonts, unsupportedImports } from "./transform.ts";

export interface NextCompatOptions {
  /** O `env` do `next.config`: `process.env.CHAVE` vira o valor no build (cliente e servidor). */
  env?: Record<string, string>;
  /** Prefixo das variáveis de ambiente públicas (padrão: `NEXT_PUBLIC_`). */
  publicPrefix?: string;
}

const PACKAGE = "@oxact/next";
const EMPTY = "\0oxact-next:empty";
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** `next/...` com camada de compatibilidade → `@oxact/next/...`. */
function aliases() {
  const out: { find: RegExp; replacement: string }[] = [];
  for (const [name, info] of Object.entries(NEXT_MODULES)) {
    if (!info.compat) continue;
    const escaped = name.replace(/[/]/g, "\\/");
    out.push({ find: new RegExp(`^${escaped}(?:\\.js)?$`), replacement: info.compat });
  }
  out.push({ find: /^@next\/font\/(google|local)$/, replacement: `${PACKAGE}/font/$1` });
  return out;
}

function lang(file: string): "ts" | "tsx" | "jsx" {
  const ext = extname(file);
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts";
  if (ext === ".tsx") return "tsx";
  return "jsx";
}

export function nextCompat(options: NextCompatOptions = {}): Plugin {
  const prefix = options.publicPrefix ?? "NEXT_PUBLIC_";
  let root = process.cwd();
  return {
    name: "oxact:next-compat",
    enforce: "pre",

    config(user, env) {
      const appRoot = user.root ?? process.cwd();
      const define: Record<string, string> = {};
      const publicEnv = loadEnv(env.mode, user.envDir === false ? appRoot : (user.envDir ?? appRoot), prefix);
      for (const [key, value] of Object.entries(publicEnv)) define[`process.env.${key}`] = JSON.stringify(value);
      for (const [key, value] of Object.entries(options.env ?? {})) define[`process.env.${key}`] = JSON.stringify(String(value));
      const userPrefix = user.envPrefix ?? "VITE_";
      return {
        define,
        envPrefix: [...new Set([...(Array.isArray(userPrefix) ? userPrefix : [userPrefix]), prefix])],
        resolve: { alias: aliases() },
      };
    },

    configResolved(resolved) {
      root = resolved.root;
      for (const file of ["middleware.ts", "middleware.js", "src/middleware.ts", "src/middleware.js"]) {
        if (existsSync(join(root, file))) {
          resolved.logger.warn(
            `[oxact] ${file} não é lido pelo oxact: mova para app/proxy.ts (o codemod \`oxact migrate\` faz isso)`,
          );
        }
      }
      if (existsSync(join(root, "pages")) || existsSync(join(root, "src/pages"))) {
        resolved.logger.warn("[oxact] pages/ (Pages Router) não é suportado: só o App Router (app/)");
      }
    },

    resolveId(id, importer) {
      if (id === "server-only") {
        if (this.environment?.config.consumer === "server") return EMPTY;
        const from = importer ? relative(root, importer) : "?";
        this.error(
          `${from} importa "server-only", mas entra no bundle do navegador. ` +
            "No oxact, page.tsx e os componentes também vão ao navegador: mova o acesso a dados para o page.server.ts (loader) ou para uma action.",
        );
      }
      if (id === "client-only") return EMPTY;
      if (id === "next" || id.startsWith("next/") || id.startsWith("@next/font/")) {
        // Os módulos com camada de compatibilidade já foram trocados pelo alias.
        const from = importer ? `${relative(root, importer)}: ` : "";
        const info = NEXT_MODULES[id];
        this.error(
          `${from}${id} não é suportado no oxact. ${info?.note ?? "É um módulo interno do Next, sem equivalente."} ` +
            "(tabela completa: docs/guia/migrar-do-next.md)",
        );
      }
      return undefined;
    },

    load(id) {
      return id === EMPTY ? "export {};" : undefined;
    },

    transform(code, id) {
      const file = id.split("?")[0];
      if (id.startsWith("\0") || file.includes("/node_modules/") || !SOURCE.test(file)) return undefined;
      if (!code.includes("next")) return undefined;
      let program: { body: Node[] };
      try {
        program = parseAst(code, { lang: lang(file) }) as unknown as { body: Node[] };
      } catch {
        return undefined; // Quem compila de fato reporta o erro de sintaxe.
      }
      const imports = nextImports(program);
      if (imports.length === 0) return undefined;
      const where = relative(root, file);
      const problems = unsupportedImports(imports);
      if (problems.length > 0) {
        this.error(problems.map((problem) => `${where}:${position(code, problem.start)}: ${problem.message}`).join("\n"));
      }
      const fonts = transformFonts(code, program, where);
      for (const warning of fonts.warnings) this.warn(warning);
      if (fonts.edits.length === 0) return undefined;
      return { code: applyEdits(code, fonts.edits), map: null };
    },
  };
}
