// `oxact migrate <pasta-next>`: o codemod do Next.js para o oxact.
//
// Lê o app inteiro em memória, aplica as conversões e devolve o relatório e as
// mudanças. Só grava com `write: true` (a CLI roda em `--dry-run` por padrão,
// mostrando o diff).

import { readFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { moduleInfo } from "@oxact/next/compat";
import { applyEdits, nextImports, removeStatement, rewriteNextImports, transformFonts } from "@oxact/next/transform";
import { type Node, parse, type Program, walk } from "./ast.ts";
import { detectMiddlewareI18n } from "./i18n.ts";
import { convertMiddleware } from "./middleware.ts";
import { findNextConfig, inlineSource, jsonSource, loadNextConfig, oxactConfigSource, translateNextConfig, type TranslatedConfig } from "./next-config.ts";
import { asyncComponents, splitPage } from "./pages.ts";
import { type Change, Project } from "./project.ts";
import { applyRecipe } from "./recipe.ts";
import { Report } from "./report.ts";
import { checkUseCache } from "./use-cache.ts";
import { PAGE_PROPS_MODULE, wrapPageProps } from "./props.ts";

export { Report } from "./report.ts";
export { unifiedDiff } from "./diff.ts";
export { matcherSource } from "./middleware.ts";
export { main } from "./cli.ts";
export type { Change } from "./project.ts";

export interface MigrateOptions {
  /** Pasta do app Next. */
  dir: string;
  /** Modo RSC (`rsc: true` no oxact.config.ts): páginas async ficam como estão. */
  rsc?: boolean;
  /** Clone do oxact: dependências `link:` para os pacotes dele (testes, antes do npm). */
  link?: string;
  /** Versão dos pacotes `@oxact/*` (padrão: `0.0.0`). */
  version?: string;
  /** Onde procurar o `node_modules` do app Next (padrão: `dir`; com `--out`, a pasta original). */
  modulesDir?: string;
  recipe?: string;
}

export interface MigrateResult {
  project: Project;
  report: Report;
  changes: Change[];
  seconds: number;
}

const SOURCE = /\.(?:tsx|ts|jsx|js|mjs|mts)$/;
const GENERATED_IMAGE = /^(opengraph-image|twitter-image|icon|apple-icon)\.(tsx|ts|jsx|js)$/;
const INTERCEPT = /^\((\.{1,3}|\.\.\)\(\.\.)\)/;
const STATIC_IMAGE = /^(opengraph-image|twitter-image|icon|apple-icon|favicon)\.(ico|png|jpg|jpeg|gif|svg|webp|avif)$/;

const VITE = "8.3.8";
const PLUGIN_REACT = "6.3.0";

export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const started = performance.now();
  const project = new Project(options.dir);
  const report = new Report();
  if (options.recipe && options.rsc) throw new Error("receita SQLite disponível apenas com SSR");
  const reviewed = options.recipe ? applyRecipe(project, options.recipe, report) : new Set<string>();
  if (report.count("blocker")) return { project, report, changes: [], seconds: (performance.now() - started) / 1000 };
  const pkgText = project.read("package.json");
  if (pkgText === null) throw new Error(`${options.dir}: sem package.json (é a pasta de um app Next?)`);
  const pkg = JSON.parse(pkgText) as Record<string, Record<string, string> | string | undefined>;
  const deps = { ...(pkg.dependencies as Record<string, string>), ...(pkg.devDependencies as Record<string, string>) };
  if (!deps.next) report.change("package.json", "o app não depende de `next`: migrando assim mesmo");

  const files = project.files();
  const appDir = files.some((file) => file.startsWith("src/app/")) && !files.some((file) => file.startsWith("app/")) ? "src/app" : "app";
  if (!files.some((file) => file.startsWith(`${appDir}/`))) report.blocker(appDir, "sem pasta app/: só o App Router é suportado");

  // next.config → oxact.config.ts
  let translated: TranslatedConfig = { config: {}, env: {}, exportDir: "out" };
  const configFile = findNextConfig(options.dir);
  if (configFile) {
    try {
      translated = await translateNextConfig(await loadNextConfig(options.dir, configFile), report);
    } catch (error) {
      report.manual(configFile, `não deu para avaliar o next.config (${(error as Error).message.split("\n")[0]}): traduza à mão para oxact.config.ts`);
    }
    project.remove(configFile);
  }
  if (options.rsc) translated.config.rsc = true;

  // middleware.ts → app/proxy.ts (ou nada, se ele só negociava o idioma).
  for (const candidate of ["middleware.ts", "middleware.js", "src/middleware.ts", "src/middleware.js", "proxy.ts", "proxy.js", "src/proxy.ts", "src/proxy.js"]) {
    if (!project.exists(candidate)) continue;
    const locale = detectMiddlewareI18n(project, appDir, candidate, report);
    if (locale) {
      if (translated.config.i18n) report.change(candidate, "o next.config já tinha i18n: valeu o dele");
      else translated.config.i18n = locale.options;
      if (locale.localeOnly) {
        project.remove(candidate);
        report.change(candidate, "o middleware só negociava o idioma: removido (o i18n do oxact faz o mesmo em Rust, antes do proxy); confira o relatório");
        continue;
      }
      report.change(
        candidate,
        "o proxy ainda tem a negociação de idioma do middleware: com o i18n em Rust, ela não roda mais (o caminho já chega com o locale) e pode sair",
      );
    }
    const target = `${appDir}/proxy${extname(candidate)}`;
    if (project.exists(target)) {
      report.manual(candidate, `${target} já existe: junte os dois à mão`);
      continue;
    }
    project.write(target, convertMiddleware(project.read(candidate) as string, candidate, target, report));
    project.remove(candidate);
  }

  if (Object.keys(translated.config).length > 0) {
    if (project.exists("oxact.config.ts")) report.manual("oxact.config.ts", "já existe: junte à mão o que veio do next.config");
    else {
      project.write("oxact.config.ts", oxactConfigSource(translated.config));
      report.auto("oxact.config.ts", `criado a partir do ${configFile ?? "next.config"}${translated.config.i18n ? " (com o i18n)" : ""}`);
    }
  }

  conventions(project, appDir, options, report);

  // Código-fonte.
  let usesCompat = false;
  for (const file of project.files()) {
    if (reviewed.has(file)) continue;
    if (!SOURCE.test(file) || file.startsWith("public/") || /(^|\/)(next|vite)\.config\./.test(file) || file.endsWith(".d.ts")) continue;
    const code = project.read(file);
    if (code === null) continue;
    try {
      const result = migrateSource(code, file, appDir, { ...options, env: Object.keys(translated.env) }, report);
      if (result.compat) usesCompat = true;
      if (result.server) {
        const serverFile = join(dirname(file), `page.server${/\.jsx?$/.test(file) ? ".js" : ".ts"}`);
        const existing = project.read(serverFile);
        project.write(serverFile, existing ? `${existing.trimEnd()}\n\n${result.server}` : result.server);
        if (existing) report.manual(serverFile, "já existia: confira o que o codemod acrescentou no fim");
      }
      if (result.code !== code) project.write(file, result.code);
    } catch (error) {
      report.manual(file, `não deu para analisar (${(error as Error).message.split("\n")[0]}); migre à mão`);
    }
  }

  // Dependências que importam next/* (next-themes, @vercel/analytics/next...): o alias do nextCompat() cobre.
  const nextDeps = Object.keys(deps).filter((name) => name !== "next" && name !== "eslint-config-next" && !name.startsWith("@next/") && dependsOnNext(options.modulesDir ?? options.dir, name));
  if (nextDeps.length > 0) report.change("package.json", `${nextDeps.join(", ")} importa(m) next/*: o nextCompat() resolve para a camada @oxact/next`);
  projectFiles(project, pkg, appDir, translated, usesCompat || nextDeps.length > 0 || Object.keys(translated.env).length > 0, options, report);
  const seconds = (performance.now() - started) / 1000;
  return { project, report, changes: project.changes(), seconds };
}

function dependsOnNext(root: string, name: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    return Boolean(manifest.peerDependencies?.next || manifest.dependencies?.next);
  } catch {
    return false;
  }
}

interface SourceResult {
  code: string;
  server: string | null;
  /** Ainda importa a camada `@oxact/next`. */
  compat: boolean;
}

/** As conversões de um arquivo, em passes (cada um relê a AST). */
export function migrateSource(code: string, file: string, appDir: string, options: Pick<MigrateOptions, "rsc"> & { env?: string[] }, report: Report): SourceResult {
  const name = basename(file);
  if (code.includes("node:sqlite") && parse(code, file).body.some(node =>
    node.type === "ImportDeclaration" && (node.source as Node).value === "node:sqlite"
  )) {
    report.manual(file, "node:sqlite requer um adaptador: use db.query/db.execute parametrizados, DATABASE_URL e revise o isolamento por sessão; não copie o banco");
  }
  const inApp = file.startsWith(`${appDir}/`);
  const js = /\.jsx?$/.test(file);
  let current = code;
  let server: string | null = null;

  if (inApp && /^page\.(tsx|ts|jsx|js)$/.test(name)) {
    const split = splitPage(current, file, { rsc: Boolean(options.rsc), js }, report);
    current = split.page;
    server = split.server;
  } else if (inApp && /^layout\.(tsx|ts|jsx|js)$/.test(name)) {
    layoutChecks(current, file, options, report);
  } else if (inApp && /^route\.(ts|js)$/.test(name)) {
    current = routeHandler(current, file, report);
  }
  if (!options.rsc && !(inApp && /^page\./.test(name))) {
    for (const component of asyncComponents(current, file)) {
      report.manual(file, `componente async ${component}: no SSR do oxact, componente não pode ser async; leve os dados para o loader da página e passe por props (ou use rsc: true)`);
    }
  }

  const passes = (text: string, target: string): { text: string; compat: boolean } => {
    const note = (label: string, to: string, message: string | undefined) => {
      if (message) report.change(`${label} → ${to}`, message);
    };
    checkUseCache(text, target, report);
    let out = text;
    let program = parse(out, target);
    const fonts = transformFonts(out, program, target);
    for (const warning of fonts.warnings) report.change(target, warning);
    if (fonts.calls > 0) {
      report.auto(target, `next/font → ${fonts.calls} chamada(s) de googleFont/localFont (@oxact/client/font)`);
      out = applyEdits(out, fonts.edits);
      program = parse(out, target);
    }
    detections(out, program, target, new Set(options.env ?? []), report);
    const rewrite = rewriteNextImports(program);
    let compat = false;
    for (const item of rewrite.items) {
      const label = item.name === "*" || item.name === "default" ? item.source : `${item.name} (${item.source})`;
      if (item.target === null) report.blocker(target, `${label}: ${item.api?.note ?? "sem equivalente no oxact"}`);
      else {
        if (item.target.startsWith("@oxact/next")) compat = true;
        // Uma nota por API (não por arquivo): a diferença é a mesma em todo lugar.
        if (item.api?.status === "diff") note(label, item.target, item.api.note);
      }
    }
    if (rewrite.edits.length > 0) {
      report.auto(target, `imports next/* → ${[...new Set(rewrite.items.map((item) => item.target).filter(Boolean))].join(", ")}`);
      out = applyEdits(out, rewrite.edits);
    }
    return { text: out, compat };
  };

  // params/searchParams no formato do Next 15+ na página, no layout e no generateMetadata.
  const propsTargets = ["default", "generateMetadata", "generateViewport"];
  if (inApp && /^(page|layout)\.(tsx|ts|jsx|js)$/.test(name)) {
    const result = wrapPageProps(current, file, propsTargets);
    current = result.code;
    for (const fn of result.wrapped) report.auto(file, `${fn === "default" ? "props da página" : fn}: params e searchParams como no Next 15 (nextPageProps)`);
  }
  const serverFile = join(dirname(file), `page.server${js ? ".js" : ".ts"}`);
  if (server) {
    const result = wrapPageProps(server, serverFile, propsTargets.slice(1));
    server = result.code;
    for (const fn of result.wrapped) report.auto(serverFile, `${fn}: params e searchParams como no Next 15 (nextPageProps)`);
  }

  const main = passes(current, file);
  const serverOut = server ? passes(server, serverFile) : null;
  const usesProps = (text: string | undefined) => Boolean(text?.includes(PAGE_PROPS_MODULE));
  return {
    code: main.text,
    server: serverOut?.text ?? null,
    compat: main.compat || Boolean(serverOut?.compat) || usesProps(main.text) || usesProps(serverOut?.text),
  };
}

function layoutChecks(code: string, file: string, options: Pick<MigrateOptions, "rsc">, report: Report) {
  const program = parse(code, file);
  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration") continue;
    const declaration = node.declaration as Node | null;
    if (declaration?.type === "VariableDeclaration") {
      const id = (declaration.declarations as Node[])[0].id as Node;
      if (id.type === "Identifier" && id.name === "experimental_ppr") {
        report.manual(file, "experimental_ppr no layout: no oxact o PPR é por página (export const ppr = true no page.server.ts de cada uma)");
      } else if (id.type === "Identifier" && ["revalidate", "dynamic", "dynamicParams", "fetchCache"].includes(id.name as string)) {
        report.manual(file, `export const ${id.name} no layout: no oxact a config de cache é por página (page.server.ts); repita nas páginas`);
      }
    }
    if (declaration?.type === "FunctionDeclaration") {
      const name = (declaration.id as Node).name as string;
      if (name === "generateStaticParams") report.manual(file, "generateStaticParams no layout: mova para o page.server.ts das páginas");
      if (name === "generateMetadata" && declaration.async) {
        report.change(file, "generateMetadata no layout fica no layout.tsx (que também vai ao navegador): não importe nada só de servidor nele");
      }
    }
  }
  if (!options.rsc) {
    const statement = program.body.find((node) => node.type === "ExportDefaultDeclaration");
    const fn = statement?.declaration as Node | undefined;
    if (fn && /Function/.test(fn.type) && fn.async) {
      report.manual(file, "layout async: no SSR, carregue os dados nos loaders das páginas (ou use rsc: true)");
    }
  }
}

function routeHandler(code: string, file: string, report: Report): string {
  const program = parse(code, file);
  const edits: { start: number; end: number; text: string }[] = [];
  for (const node of program.body) {
    const declaration = node.declaration as Node | undefined;
    if (node.type !== "ExportNamedDeclaration" || declaration?.type !== "VariableDeclaration") continue;
    const id = (declaration.declarations as Node[])[0].id as Node;
    const name = id.name as string;
    if (["runtime", "preferredRegion", "maxDuration", "fetchCache"].includes(name)) {
      edits.push(removeStatement(code, node.start, node.end));
      report.change(file, `${name} removido: sem equivalente (um runtime só, no V8)`);
    } else if (name === "revalidate") {
      report.manual(file, "revalidate num route handler: o oxact não cacheia route handlers; use cache.wrap ou um Cache-Control");
    }
  }
  return edits.length ? applyEdits(code, edits) : code;
}

/** O que não dá para converter, mas dá para apontar. */
function detections(code: string, program: Program, file: string, configEnv: Set<string>, report: Report) {
  const envNames = new Set<string>();
  walk(program, (node) => {
    if (node.type === "CallExpression" && (node.callee as Node).type === "Identifier" && (node.callee as Node).name === "fetch") {
      const options = (node.arguments as Node[])[1];
      if (options?.type === "ObjectExpression") {
        for (const property of options.properties as Node[]) {
          const key = (property.key as Node | undefined)?.name ?? (property.key as Node | undefined)?.value;
          if (key === "next") report.change(file, "fetch com { next: { revalidate, tags } }: o oxact não cacheia fetch; use cache.wrap (ou o cache da página)");
          if (key === "cache" && code.slice(property.start, property.end).includes("force-cache")) {
            report.change(file, 'fetch com cache: "force-cache": o oxact não cacheia fetch; use cache.wrap');
          }
        }
      }
    }
    if (node.type === "MemberExpression" && !node.computed) {
      const object = node.object as Node;
      if (object.type === "MemberExpression" && (object.object as Node).type === "Identifier" && (object.object as Node).name === "process" && (object.property as Node).name === "env") {
        const name = (node.property as Node).name as string;
        if (name !== "NODE_ENV" && !name.startsWith("NEXT_PUBLIC_") && !configEnv.has(name)) envNames.add(name);
      }
    }
    if (node.type === "CallExpression" && (node.callee as Node).type === "Identifier" && (node.callee as Node).name === "use") {
      const arg = (node.arguments as Node[])[0];
      if (arg?.type === "Identifier" && (arg.name === "params" || arg.name === "searchParams") && !code.includes("nextPageProps(")) {
        report.manual(file, `use(${arg.name as string}): no oxact a página recebe ${arg.name === "params" ? "params como objeto" : "searchParams como URLSearchParams"}; troque use(${arg.name as string}) por ${arg.name === "params" ? "params" : "Object.fromEntries(searchParams)"}`);
      }
    }
  });
  if (envNames.size > 0) {
    report.manual(
      file,
      `process.env.${[...envNames].join(", process.env.")}: o servidor do oxact não tem process.env em runtime; passe por nextCompat({ env }) (fica no build) ou leia a config no loader`,
    );
  }
  for (const entry of nextImports(program)) {
    if (!moduleInfo(entry.source)) report.blocker(file, `${entry.source}: módulo interno do Next, sem equivalente`);
  }
}

/** Convenções de arquivo do App Router que mudam. */
function conventions(project: Project, appDir: string, options: MigrateOptions, report: Report) {
  const files = project.files();
  for (const dir of ["pages", "src/pages"]) {
    if (files.some((file) => file.startsWith(`${dir}/`))) report.blocker(dir, "Pages Router não é suportado: migre as páginas para app/ (App Router)");
  }
  for (const file of ["instrumentation.ts", "instrumentation.js", "src/instrumentation.ts", "instrumentation-client.ts", "src/instrumentation-client.ts"]) {
    if (files.includes(file)) report.manual(file, "instrumentation: sem equivalente direto; o OpenTelemetry nativo do oxact é configurado por variáveis de ambiente (docs/guia/observabilidade.md)");
  }
  if (files.some((file) => file.endsWith(".mdx"))) report.blocker("*.mdx", "páginas MDX: adicione @mdx-js/rollup ao vite.config.ts e confira as rotas à mão");
  // app/cron/ é das tarefas agendadas no oxact (cada arquivo é um cron).
  if (files.some((file) => file.startsWith(`${appDir}/cron/`) && /\/(route|page)\.(tsx|ts|jsx|js)$/.test(file))) {
    report.manual(`${appDir}/cron`, "app/cron/ é reservado às tarefas agendadas do oxact (cada arquivo vira um cron): mova as rotas daqui (ex.: app/api/cron/) ou troque-as por tarefas (docs/guia/cron.md)");
  }
  const vercel = project.read("vercel.json");
  if (vercel) {
    try {
      const crons = (JSON.parse(vercel) as { crons?: { path: string; schedule: string }[] }).crons ?? [];
      for (const cron of crons) {
        report.manual("vercel.json", `Vercel Cron ${cron.schedule} → ${cron.path}: crie app/cron/<nome>.ts com export const schedule = "${cron.schedule}" e o trabalho do route handler (docs/guia/cron.md)`);
      }
    } catch {
      // vercel.json inválido: o Next também não o leria.
    }
  }

  const appFiles = files.filter((file) => file.startsWith(`${appDir}/`));
  // Todo @slot precisa de default.tsx (como no Next 16): cria o que faltar.
  const slotDirs = new Set(appFiles.map((file) => /^(.*\/@[^/]+)\//.exec(file)?.[1]).filter((dir): dir is string => Boolean(dir) && !dir!.split("/").slice(0, -1).some((s) => s.startsWith("@"))));
  for (const dir of slotDirs) {
    report.auto(dir, "rota paralela (@slot): igual no oxact (o layout recebe a prop)");
    if (["tsx", "ts", "jsx", "js"].some((ext) => project.exists(`${dir}/default.${ext}`))) continue;
    const ext = appFiles.some((file) => file.startsWith(`${dir}/`) && /\.tsx?$/.test(file)) ? "tsx" : "jsx";
    project.write(`${dir}/default.${ext}`, "// O slot quando a URL não casa nenhuma página dele (obrigatório, como no Next 16).\nexport default function Default() {\n  return null;\n}\n");
    report.auto(`${dir}/default.${ext}`, "criado: todo slot precisa de default.tsx (no Next 15 era opcional); mostra nada");
  }
  for (const file of appFiles) {
    const name = basename(file);
    const dir = dirname(file);
    const segments = dir.split("/");
    const slotDepth = segments.filter((segment) => segment.startsWith("@")).length;
    const intercept = segments.findIndex((segment) => INTERCEPT.test(segment));
    if (slotDepth > 1) {
      report.blocker(file, "@slot dentro de @slot não é suportado");
      continue;
    }
    if (intercept >= 0 && !segments.slice(0, intercept).some((segment) => segment.startsWith("@"))) {
      report.blocker(file, "rota interceptada fora de um @slot não é suportada: ponha a pasta (.)x dentro de um slot (ex.: @modal/(.)x)");
      continue;
    }
    if (slotDepth === 1 && /^route\.(ts|js)$/.test(name)) {
      report.blocker(file, "route.ts dentro de um @slot não é suportado");
      continue;
    }
    if (intercept >= 0 && /^page\./.test(name)) {
      report.auto(file, "rota interceptada: igual no oxact (abre no slot na navegação; recarregando, a página cheia)");
      if (options.rsc) report.change(file, "no modo RSC não há interceptação: o link abre a página cheia");
    }
    if (/^template\.(tsx|ts|jsx|js)$/.test(name)) {
      const layout = ["tsx", "ts", "jsx", "js"].some((ext) => project.exists(`${dir}/layout.${ext}`));
      if (layout) report.manual(file, "template.tsx junto de layout.tsx: o oxact não tem template; junte o conteúdo ao layout");
      else {
        const target = `${dir}/layout${extname(file)}`;
        project.move(file, target);
        report.auto(file, `template → ${target}`);
        report.change(target, "era template.tsx: como layout, não remonta a cada navegação");
      }
    } else if (GENERATED_IMAGE.test(name)) {
      report.blocker(file, `${name} (imagem gerada): não suportado (sem satori/resvg); gere a imagem no build e sirva de public/`);
    } else if (STATIC_IMAGE.test(name)) {
      const rel = dir === appDir ? "" : `${dir.slice(appDir.length + 1)}/`;
      const target = `public/${rel}${name}`;
      if (project.exists(target)) {
        report.manual(file, `${target} já existe`);
        continue;
      }
      project.rename(file, target);
      if (name.startsWith("favicon")) report.auto(file, `→ ${target} (o navegador pede /favicon.ico sozinho)`);
      else {
        const kind = name.split(".")[0];
        const field = kind === "icon" ? "icons.icon" : kind === "apple-icon" ? "icons.apple" : kind === "opengraph-image" ? "openGraph.images" : "twitter.images";
        report.auto(file, `→ ${target}`);
        report.manual(dir === appDir ? `${appDir}/layout` : dir, `${name}: o oxact não gera a tag sozinho; adicione \`${field}: "/${rel}${name}"\` ao metadata`);
      }
    } else if (/^(sitemap|robots|manifest)\.(tsx|ts|jsx|js)$/.test(name) && dir !== appDir) {
      report.manual(file, `${name} fora da raiz de app/: o oxact só lê na raiz`);
    }
  }
}

function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** package.json, tsconfig.json, vite.config.ts, tipos e .gitignore. */
function projectFiles(
  project: Project,
  pkg: Record<string, unknown>,
  appDir: string,
  translated: TranslatedConfig,
  compat: boolean,
  options: MigrateOptions,
  report: Report,
) {
  const version = options.version ?? "0.0.0";
  const dep = (name: string) => (options.link ? `link:${join(options.link, "packages", name.slice("@oxact/".length))}` : version);
  const dependencies = { ...((pkg.dependencies as Record<string, string>) ?? {}) };
  const devDependencies = { ...((pkg.devDependencies as Record<string, string>) ?? {}) };
  const removed: string[] = [];
  for (const list of [dependencies, devDependencies]) {
    for (const name of Object.keys(list)) {
      if (name === "next" || name === "eslint-config-next" || name.startsWith("@next/")) {
        if (name === "@next/third-parties") report.manual("package.json", "@next/third-parties: troque GoogleAnalytics/GoogleTagManager por <Script> (next/script)");
        if (name === "@next/mdx") report.manual("package.json", "@next/mdx: use @mdx-js/rollup no vite.config.ts");
        delete list[name];
        removed.push(name);
      }
    }
  }
  dependencies["@oxact/client"] = dep("@oxact/client");
  dependencies["@oxact/router"] = dep("@oxact/router");
  dependencies["@oxact/server"] = dep("@oxact/server");
  if (compat) dependencies["@oxact/next"] = dep("@oxact/next");
  devDependencies["@oxact/cli"] = dep("@oxact/cli");
  devDependencies["@oxact/vite"] = dep("@oxact/vite");
  devDependencies["@vitejs/plugin-react"] ??= PLUGIN_REACT;
  devDependencies.vite ??= VITE;
  const react = dependencies.react ?? "";
  if (react && !/19\.3/.test(react)) report.change("package.json", `react ${react}: o oxact é testado com o React 19.3 (o build avisa se a versão for outra)`);

  const scripts = { ...((pkg.scripts as Record<string, string>) ?? {}) };
  const build = translated.output === "export" ? `oxact build --static ${translated.exportDir}` : translated.output === "standalone" ? "oxact build --binary dist/app" : "oxact build";
  for (const [name, command] of Object.entries(scripts)) {
    let next = command
      .replace(/\bnext dev\b(?:\s+--(?:turbo(?:pack)?|webpack))?/g, "oxact dev")
      .replace(/\bnext build\b(?:\s+--(?:turbo(?:pack)?|webpack))?/g, build)
      .replace(/\bnext start\b/g, "oxact start");
    if (/\bnext lint\b/.test(next)) {
      delete scripts[name];
      report.manual("package.json", `script "${name}" (next lint) removido: rode o ESLint direto (eslint .)`);
      continue;
    }
    if (/\bnext\b(?!-)/.test(next) && !/oxact/.test(next)) report.manual("package.json", `script "${name}": ${command} usa o next; confira`);
    next = next.replace(/\s+-p\s+(\d+)/, " --port $1");
    scripts[name] = next;
  }
  scripts.dev ??= "oxact dev";
  scripts.build ??= build;
  scripts.start ??= "oxact start";
  const sorted = (list: Record<string, string>) => Object.fromEntries(Object.entries(list).sort(([a], [b]) => a.localeCompare(b)));
  const out = { ...pkg, type: pkg.type ?? "module", scripts, dependencies: sorted(dependencies), devDependencies: sorted(devDependencies) };
  if (!pkg.type) {
    // Com "type": "module", configs CommonJS na raiz precisam ser .cjs.
    for (const file of project.files().filter((path) => !path.includes("/") && /\.config\.js$/.test(path))) {
      if (/\bmodule\.exports\b|\brequire\(/.test(project.read(file) ?? "")) {
        project.move(file, file.replace(/\.js$/, ".cjs"));
        report.auto(file, `→ ${file.replace(/\.js$/, ".cjs")} (CommonJS num pacote ESM)`);
      }
    }
  }
  project.write("package.json", `${JSON.stringify(out, null, 2)}\n`);
  report.auto("package.json", `scripts → oxact; dependências: −${removed.join(", −") || "nada"}, +@oxact/*, vite, @vitejs/plugin-react`);
  if (!pkg.type) report.change("package.json", '"type": "module" adicionado (o oxact é ESM; arquivos CommonJS precisam ser .cjs)');

  // tsconfig.json
  const tsconfigText = project.read("tsconfig.json");
  if (tsconfigText !== null) {
    try {
      const tsconfig = JSON.parse(stripJsonComments(tsconfigText)) as { compilerOptions?: Record<string, unknown>; include?: string[] };
      const compilerOptions = { ...(tsconfig.compilerOptions ?? {}) };
      if (Array.isArray(compilerOptions.plugins)) {
        compilerOptions.plugins = (compilerOptions.plugins as { name?: string }[]).filter((plugin) => plugin.name !== "next");
        if ((compilerOptions.plugins as unknown[]).length === 0) delete compilerOptions.plugins;
      }
      if (compilerOptions.jsx === "preserve") compilerOptions.jsx = "react-jsx";
      // --link resolve os fontes TS do clone, que importam arquivos com extensão.
      if (options.link && compilerOptions.noEmit === true) compilerOptions.allowImportingTsExtensions ??= true;
      delete compilerOptions.incremental;
      const include = (tsconfig.include ?? []).filter((entry) => entry !== "next-env.d.ts" && !entry.startsWith(".next/"));
      for (const entry of ["oxact-env.d.ts", ".oxact/*.d.ts"]) if (!include.includes(entry)) include.unshift(entry);
      project.write("tsconfig.json", `${jsonSource({ ...tsconfig, compilerOptions, include })}\n`);
      report.auto("tsconfig.json", "sem o plugin next e o next-env.d.ts; inclui as rotas tipadas (.oxact/routes.d.ts)");
    } catch {
      report.manual("tsconfig.json", "não deu para ler; tire o plugin `next` e inclua `.oxact/*.d.ts`");
    }
  }
  if (project.exists("next-env.d.ts")) project.remove("next-env.d.ts");
  if (tsconfigText !== null && !project.exists("oxact-env.d.ts")) {
    project.write("oxact-env.d.ts", '/// <reference types="vite/client" />\n// Tipos de CSS Modules, imagens e import.meta.env (antes vinham do next-env.d.ts).\n');
  }

  // vite.config.ts
  if (["vite.config.ts", "vite.config.js", "vite.config.mjs"].some((file) => project.exists(file))) {
    report.manual("vite.config.ts", "já existe: adicione nextCompat(), react() e oxact() aos plugins");
  } else {
    const env = Object.keys(translated.env).length ? inlineSource({ env: translated.env }) : "";
    const oxactOptions = appDir === "app" ? "" : `{ appDir: ${JSON.stringify(appDir)} }`;
    const lines = [
      ...(compat ? ['import { nextCompat } from "@oxact/next/vite";'] : []),
      'import { oxact } from "@oxact/vite";',
      'import react from "@vitejs/plugin-react";',
      'import { defineConfig } from "vite";',
      "",
      "export default defineConfig({",
      `  plugins: [${compat ? `nextCompat(${env}), ` : ""}react(), oxact(${oxactOptions})],`,
      "  // Os `paths` do tsconfig (ex.: `@/*`), como no Next.",
      "  resolve: { tsconfigPaths: true },",
      "});",
      "",
    ];
    project.write("vite.config.ts", lines.join("\n"));
    report.auto("vite.config.ts", `criado${compat ? " (com nextCompat() para o que ainda importa next/*)" : ""}`);
  }

  const gitignore = project.read(".gitignore");
  if (gitignore !== null) {
    const add = ["dist", ".oxact"].filter((entry) => !gitignore.split("\n").some((line) => line.trim().replace(/^\//, "").replace(/\/$/, "") === entry));
    if (add.length) project.write(".gitignore", `${gitignore.trimEnd()}\n\n# oxact\n${add.map((entry) => `/${entry}`).join("\n")}\n`);
  }
}
