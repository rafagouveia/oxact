// Typed routes: o plugin gera `.oxact/routes.d.ts` com a união das rotas
// de `app/` e dos parâmetros de cada uma. `Link href`, `router.push`,
// `redirect()` e `PageProps<"/rota/[id]">` passam a ser checados pelo `tsc`.
//
// O arquivo só declara tipos (nenhum JS muda). O `tsconfig` do app o inclui;
// sem ele, `Href` volta a ser `string`.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";
import { ROUTE_FILE, type ScannedApp, type Segment, scanApp } from "./routes.ts";

/** O que os tipos precisam do i18n: os locales e o parâmetro de raiz. */
export interface RouteTypesI18n {
  locales: string[];
  param: string;
}

/** O parâmetro de raiz do locale (`[lang]`), se a rota começa por ele. */
function localeParam(segments: Segment[], i18n?: RouteTypesI18n | null): boolean {
  const first = segments[0];
  return Boolean(i18n && first?.type === "dynamic" && first.name === i18n.param);
}

const localeUnion = (i18n: RouteTypesI18n) => i18n.locales.map((l) => JSON.stringify(l)).join(" | ");

/** Onde o `.d.ts` fica, relativo à raiz do Vite. */
export const ROUTE_TYPES_FILE = ".oxact/routes.d.ts";

/** Tipo dos parâmetros de uma rota: `{ id: string; slug: string[] }`. */
function paramsType(segments: Segment[], i18n?: RouteTypesI18n | null): string {
  const localized = localeParam(segments, i18n);
  const fields = segments.flatMap((s, index) => {
    if (s.type === "dynamic" && index === 0 && localized && i18n) return [`${JSON.stringify(s.name)}: ${localeUnion(i18n)}`];
    if (s.type === "dynamic") return [`${JSON.stringify(s.name)}: string`];
    if (s.type === "catchall") return [`${JSON.stringify(s.name)}${s.optional ? "?" : ""}: string[]`];
    return [];
  });
  return fields.length ? `{ ${fields.join("; ")} }` : "{}";
}

/** Escapa texto literal dentro de um template literal type. */
function literal(text: string): string {
  return text.replace(/[\\`$]/g, (c) => `\\${c}`);
}

/**
 * URLs que casam a rota, como template literal types: `/tarefas/${string}`.
 * O catch-all opcional também casa o caminho do pai.
 */
function hrefType(segments: Segment[], i18n?: RouteTypesI18n | null): string {
  const localized = localeParam(segments, i18n);
  const build = (list: Segment[], offset = 0) =>
    `/${list
      .map((s, index) =>
        s.type === "static"
          ? literal(s.value)
          : index + offset === 0 && localized && i18n
            ? `\${${localeUnion(i18n)}}`
            : "${string}",
      )
      .join("/")}`;
  const last = segments.at(-1);
  const forms = [build(segments)];
  if (last?.type === "catchall" && last.optional) forms.push(build(segments.slice(0, -1)));
  // i18n: o `Link` põe o locale da página; o caminho sem ele também vale.
  if (localized) {
    const bare = segments.slice(1);
    forms.push(build(bare, 1));
    if (last?.type === "catchall" && last.optional && bare.length > 0) forms.push(build(bare.slice(0, -1), 1));
  }
  return [...new Set(forms)].map((f) => `\`${f}\``).join(" | ");
}

function importPath(from: string, file: string): string {
  let path = relative(from, file).split(sep).join("/").replace(/\.(tsx|ts|jsx|js)$/, "");
  if (!path.startsWith(".")) path = `./${path}`;
  return JSON.stringify(path);
}

/** Conteúdo do `.d.ts` para o app escaneado. `outDir` é a pasta do arquivo. */
export function routeTypes(app: ScannedApp, outDir: string, i18n?: RouteTypesI18n | null): string {
  const entries = app.routes.map((route) => {
    const data =
      route.kind === "page" && route.server
        ? `LoaderData<typeof import(${importPath(outDir, route.server)})>`
        : "undefined";
    return (
      `    ${JSON.stringify(route.path)}: {\n` +
      `      kind: ${JSON.stringify(route.kind)};\n` +
      `      params: ${paramsType(route.segments, i18n)};\n` +
      `      href: ${hrefType(route.segments, i18n)};\n` +
      `      data: ${data};\n` +
      "    };"
    );
  });
  return [
    "// Gerado pelo @oxact/vite a partir de app/ (typed routes). Não edite:",
    "// o arquivo é recriado quando uma rota é criada ou removida.",
    "",
    "type LoaderData<M> = M extends { loader: (...args: never[]) => infer R } ? Awaited<R> : undefined;",
    "",
    "declare global {",
    "  namespace Oxact {",
    "    interface Routes {",
    ...entries,
    "    }",
    "  }",
    "}",
    "",
    "export {};",
    "",
  ].join("\n");
}

/** Grava o `.d.ts` se o conteúdo mudou. Devolve `true` se gravou. */
export function writeRouteTypes(appDir: string, root: string, i18n?: RouteTypesI18n | null): boolean {
  const file = join(root, ROUTE_TYPES_FILE);
  const content = routeTypes(scanApp(appDir), dirname(file), i18n);
  if (existsSync(file) && readFileSync(file, "utf8") === content) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return true;
}

function isInside(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Plugin que mantém o `.d.ts` em dia, no build e no dev. */
export function typedRoutesPlugin(options: {
  appDir?: string;
  /** i18n da config (locales e parâmetro de raiz). */
  i18n?: () => Promise<RouteTypesI18n | null>;
}): Plugin {
  let root = process.cwd();
  let appDir = resolve(root, options.appDir ?? "app");
  const write = async (log?: { warn(message: string): void }) => {
    try {
      const i18n = options.i18n ? await options.i18n().catch(() => null) : null;
      writeRouteTypes(appDir, root, i18n);
    } catch (error) {
      // Erro de rota (conflito, segmento inválido) já falha o build pelo
      // plugin principal; aqui só não atualiza os tipos.
      log?.warn(`[oxact] typed routes: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return {
    name: "oxact:typed-routes",
    configResolved(config) {
      root = config.root;
      appDir = resolve(root, options.appDir ?? "app");
    },
    async buildStart() {
      await write();
    },
    configureServer(server) {
      void write(server.config.logger);
      const onChange = (file: string) => {
        if (isInside(appDir, file) && ROUTE_FILE.test(basename(file))) void write(server.config.logger);
      };
      server.watcher.on("add", onChange);
      server.watcher.on("unlink", onChange);
    },
  };
}
