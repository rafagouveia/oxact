// `next.config.(js|mjs|cjs|ts|mts)` → `oxact.config.ts`.
//
// O arquivo é avaliado como o Next avalia (é código do próprio app): uma
// função recebe a fase de build, e `redirects`/`rewrites`/`headers` podem ser
// assíncronos. O que tem equivalente vira campo do `oxact.config.ts`; o
// `env`, opção do `nextCompat()`; o `output`, flag do `oxact build`. O
// resto vira aviso no relatório.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { translateNextI18n } from "./i18n.ts";
import type { Report } from "./report.ts";

export const NEXT_CONFIG_FILES = ["next.config.ts", "next.config.mts", "next.config.mjs", "next.config.js", "next.config.cjs"];

export interface TranslatedConfig {
  /** Campos do `oxact.config.ts`. */
  config: Record<string, unknown>;
  /** `env` do next.config (vai para `nextCompat({ env })`). */
  env: Record<string, string>;
  /** `output: "export"` → `oxact build --static out`; `"standalone"` → `--binary`. */
  output?: "export" | "standalone";
  /** `distDir` do `output: export` (padrão `out`). */
  exportDir: string;
}

export function findNextConfig(root: string): string | undefined {
  return NEXT_CONFIG_FILES.find((file) => existsSync(join(root, file)));
}

/** Avalia o next.config (o default pode ser objeto, função ou promise). */
export async function loadNextConfig(root: string, file: string): Promise<Record<string, unknown>> {
  const url = `${pathToFileURL(join(root, file)).href}?t=${Date.now()}`;
  // O Node avisa que o package.json do app Next não tem "type": "module": é esperado.
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (/Module type of|MODULE_TYPELESS/.test(text) || rest.some((item) => typeof item === "string" && item.includes("MODULE_TYPELESS"))) return;
    (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  let module: { default?: unknown };
  try {
    module = (await import(url)) as { default?: unknown };
  } finally {
    process.emitWarning = emitWarning;
  }
  let value: unknown = module.default ?? module;
  if (typeof value === "function") value = await (value as (phase: string, ctx: unknown) => unknown)("phase-production-build", { defaultConfig: {} });
  value = await value;
  if (!value || typeof value !== "object") throw new Error(`${file} não exporta um objeto de configuração`);
  return value as Record<string, unknown>;
}

const IGNORED: Record<string, string> = {
  poweredByHeader: "o oxact não envia `x-powered-by`",
  reactStrictMode: "o StrictMode fica a cargo do app (`<StrictMode>` no layout, se quiser)",
  typedRoutes: "rotas tipadas já vêm ligadas no oxact",
  eslint: "o oxact não roda lint no build",
  typescript: "o oxact não checa tipos no build (rode `tsc --noEmit` no CI)",
  devIndicators: "sem indicador de dev",
  generateEtags: "ETag só nas páginas do ISR e nos arquivos estáticos (no Rust)",
  productionBrowserSourceMaps: "use `build.sourcemap` no vite.config.ts",
  turbopack: "o oxact empacota com o Vite (Rolldown)",
  webpack: "o oxact empacota com o Vite: traduza o loader/plugin para um plugin do Vite",
  transpilePackages: "o Vite já transpila dependências ESM",
  serverExternalPackages: "o servidor roda no V8, sem Node: nada fica externo",
  bundlePagesRouterDependencies: "Pages Router não é suportado",
  allowedDevOrigins: "o dev do oxact só aceita localhost",
  agentRules: "o create-oxact já gera AGENTS.md",
  outputFileTracingRoot: "não há file tracing: o build gera um binário",
  outputFileTracingIncludes: "não há file tracing: o build gera um binário",
  outputFileTracingExcludes: "não há file tracing: o build gera um binário",
  cacheComponents: "no oxact o PPR é por página (`export const ppr = true` no page.server.ts) e o `\"use cache\"` é nativo, sem flag",
  cacheLife: "perfis próprios do `cacheLife` não existem: use os padrões (`\"hours\"`...) ou `cacheLife({ revalidate, expire })`",
  cacheHandler: "o cache é o do Rust (memória, com Redis ou disco atrás: docs/guia/cache-distribuido.md)",
  cacheMaxMemorySize: "o limite do cache é do Rust",
  logging: "o log é o do Rust (`RUST_LOG`)",
  skipTrailingSlashRedirect: "sem equivalente: a barra final segue `trailingSlash`",
  skipMiddlewareUrlNormalize: "sem equivalente",
  skipProxyUrlNormalize: "sem equivalente",
  staticPageGenerationTimeout: "o build usa o limite das renderizações",
  sassOptions: "configure o Sass em `css.preprocessorOptions` do vite.config.ts",
  compiler: "use os plugins do Vite (ex.: `babel-plugin-react-compiler` no @vitejs/plugin-react)",
  reactCompiler: "ligue o React Compiler no @vitejs/plugin-react (`babel.plugins`)",
  modularizeImports: "o Rolldown faz tree shaking dos barrels",
  pageExtensions: "o oxact lê .tsx, .ts, .jsx e .js",
  experimental: "opções experimentais do Next não têm equivalente",
  htmlLimitedBots: "o oxact sempre faz streaming",
  crossOrigin: "use o atributo no `<Script>`",
  deploymentId: "sem skew protection: o binário leva o cliente junto",
  assetPrefix: "sem prefixo de assets (CDN na frente do binário)",
  distDir: "o build vai para dist/",
  cleanDistDir: "o build limpa dist/",
  onDemandEntries: "o dev compila sob demanda",
  httpAgentOptions: "o fetch do servidor é o do Rust",
};

type Rule = Record<string, unknown>;

function rules(value: unknown, report: Report, field: string): Rule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((rule: Rule) => {
    const out: Rule = {};
    for (const [key, item] of Object.entries(rule)) {
      if (key === "basePath" || key === "locale") {
        if (item === false) report.change("next.config", `${field}: \`${key}: false\` em ${rule.source} ignorado (sem basePath/i18n)`);
        continue;
      }
      out[key] = item;
    }
    return [out];
  });
}

function isExternal(destination: unknown): boolean {
  return typeof destination === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(destination);
}

function rewriteList(list: Rule[], report: Report, where: string): Rule[] {
  return list.filter((rule) => {
    if (!isExternal(rule.destination)) return true;
    report.manual(
      "next.config",
      `rewrite ${where}${rule.source} → ${rule.destination}: proxy reverso para fora do app não é suportado; crie um route handler que faz o fetch`,
    );
    return false;
  });
}

async function resolveMaybe(value: unknown): Promise<unknown> {
  return typeof value === "function" ? await (value as () => unknown)() : value;
}

export async function translateNextConfig(raw: Record<string, unknown>, report: Report): Promise<TranslatedConfig> {
  const config: Record<string, unknown> = {};
  const result: TranslatedConfig = { config, env: {}, exportDir: "out" };
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    switch (key) {
      case "redirects": {
        const list = rules(await resolveMaybe(value), report, "redirects");
        if (list.length) config.redirects = list;
        report.auto("next.config", `redirects: ${list.length} regra(s) → oxact.config.ts (aplicadas em Rust)`);
        break;
      }
      case "rewrites": {
        const resolved = await resolveMaybe(value);
        if (Array.isArray(resolved)) {
          const list = rewriteList(rules(resolved, report, "rewrites"), report, "");
          if (list.length) config.rewrites = list;
        } else if (resolved && typeof resolved === "object") {
          const phases: Record<string, Rule[]> = {};
          for (const phase of ["beforeFiles", "afterFiles", "fallback"]) {
            const list = rewriteList(rules((resolved as Record<string, unknown>)[phase], report, "rewrites"), report, `(${phase}) `);
            if (list.length) phases[phase] = list;
          }
          if (Object.keys(phases).length) config.rewrites = phases;
        }
        report.auto("next.config", "rewrites → oxact.config.ts (só destinos internos)");
        break;
      }
      case "headers": {
        const list = rules(await resolveMaybe(value), report, "headers");
        if (list.length) config.headers = list;
        report.auto("next.config", `headers: ${list.length} regra(s) → oxact.config.ts`);
        break;
      }
      case "trailingSlash":
        config.trailingSlash = Boolean(value);
        report.auto("next.config", `trailingSlash: ${Boolean(value)}`);
        break;
      case "images": {
        const images = { ...(value as Record<string, unknown>) };
        const out: Record<string, unknown> = {};
        const patterns: unknown[] = [];
        for (const [field, item] of Object.entries(images)) {
          if (item === undefined) continue;
          if (field === "remotePatterns" && Array.isArray(item)) {
            for (const pattern of item) {
              if (pattern instanceof URL || typeof pattern === "string") {
                const url = new URL(String(pattern));
                patterns.push({ protocol: url.protocol.replace(":", ""), hostname: url.hostname, ...(url.port ? { port: url.port } : {}), pathname: url.pathname === "/" ? "/**" : url.pathname });
              } else patterns.push(pattern);
            }
          } else if (field === "domains" && Array.isArray(item)) {
            for (const hostname of item) patterns.push({ hostname });
            report.change("next.config", "images.domains (descontinuado) → images.remotePatterns");
          } else if (["deviceSizes", "imageSizes", "formats", "qualities", "minimumCacheTTL", "unoptimized", "dangerouslyAllowLocalIP"].includes(field)) {
            out[field] = item;
          } else if (field === "loader" || field === "loaderFile" || field === "path") {
            if (item !== "default" && !(field === "path" && item === "/_next/image")) {
              report.manual("next.config", `images.${field}: loader próprio não é suportado na config; use a prop \`loader\` do <Image> (camada next/image) ou \`unoptimized\``);
            }
          } else if (field === "localPatterns") {
            report.change("next.config", "images.localPatterns ignorado: o otimizador aceita qualquer arquivo de public/");
          } else if (field === "dangerouslyAllowSVG" || field === "contentSecurityPolicy" || field === "contentDispositionType") {
            report.change("next.config", `images.${field} ignorado: SVG sai como está, sem passar pelo otimizador`);
          } else if (field === "disableStaticImages") {
            report.change("next.config", "images.disableStaticImages ignorado");
          } else {
            report.change("next.config", `images.${field} ignorado`);
          }
        }
        if (patterns.length) out.remotePatterns = patterns;
        if (Object.keys(out).length) config.images = out;
        report.auto("next.config", `images → oxact.config.ts (${patterns.length} remotePattern(s))`);
        break;
      }
      case "env":
        for (const [name, item] of Object.entries(value as Record<string, unknown>)) result.env[name] = String(item);
        report.auto("next.config", `env: ${Object.keys(result.env).length} variável(is) → nextCompat({ env }) no vite.config.ts (trocadas no build)`);
        break;
      case "output":
        if (value === "export" || value === "standalone") result.output = value;
        report.auto(
          "next.config",
          value === "export"
            ? "output: 'export' → `oxact build --static out` no script de build"
            : value === "standalone"
              ? "output: 'standalone' → `oxact build --binary dist/app` (um executável com tudo)"
              : `output: ${String(value)} ignorado`,
        );
        break;
      case "compress":
        if (value === false) {
          config.server = { ...(config.server as object), compression: false };
          report.auto("next.config", "compress: false → server.compression: false");
        }
        break;
      case "basePath":
        if (value) report.blocker("next.config", `basePath (${String(value)}) não é suportado: sirva o app na raiz do domínio (ou um proxy que remove o prefixo)`);
        break;
      case "i18n": {
        const i18n = translateNextI18n(value, report);
        if (i18n) config.i18n = i18n;
        break;
      }
      case "publicRuntimeConfig":
      case "serverRuntimeConfig":
        report.manual("next.config", `${key} não existe: passe os valores pelo \`env\` do nextCompat() ou leia-os no loader`);
        break;
      case "experimental":
        if ((value as { ppr?: unknown }).ppr) report.change("next.config", "experimental.ppr: no oxact o PPR é por página (export const ppr = true no page.server.ts; o codemod troca o experimental_ppr das páginas)");
        report.change("next.config", `experimental ignorado: ${IGNORED.experimental}`);
        break;
      default:
        if (key in IGNORED) report.change("next.config", `${key} ignorado: ${IGNORED[key]}`);
        else report.change("next.config", `${key}: campo desconhecido, ignorado`);
    }
  }
  return result;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** Numa linha só, se couber (`{ a: 1 }`, `["x"]`). */
export function inlineSource(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inlineSource).join(", ")}]`;
  if (value && typeof value === "object" && !(value instanceof RegExp)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (entries.length === 0) return "{}";
    return `{ ${entries.map(([key, item]) => `${IDENTIFIER.test(key) ? key : JSON.stringify(key)}: ${inlineSource(item)}`).join(", ")} }`;
  }
  return value instanceof RegExp ? value.toString() : (JSON.stringify(value) ?? "undefined");
}

/** Valor como código TS legível (chaves sem aspas quando dá). */
export function toSource(value: unknown, indent = ""): string {
  const next = `${indent}  `;
  const inline = inlineSource(value);
  if (inline.length + indent.length <= 80) return inline;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((item) => `${next}${toSource(item, next)},`).join("\n")}\n${indent}]`;
  }
  if (value instanceof RegExp) return value.toString();
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (entries.length === 0) return "{}";
    const body = entries.map(([key, item]) => `${next}${IDENTIFIER.test(key) ? key : JSON.stringify(key)}: ${toSource(item, next)},`);
    return `{\n${body.join("\n")}\n${indent}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** JSON numa linha, com espaços (`{ "a": [1, 2] }`). */
function inlineJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inlineJson).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    return entries.length ? `{ ${entries.map(([key, item]) => `${JSON.stringify(key)}: ${inlineJson(item)}`).join(", ")} }` : "{}";
  }
  return JSON.stringify(value) ?? "null";
}

/** JSON com arrays e objetos curtos numa linha (como o tsconfig do create-next-app). */
export function jsonSource(value: unknown, indent = ""): string {
  const inline = inlineJson(value);
  if (value === null || typeof value !== "object" || indent.length + inline.length <= 72) return inline;
  const next = `${indent}  `;
  if (Array.isArray(value)) return `[\n${value.map((item) => `${next}${jsonSource(item, next)}`).join(",\n")}\n${indent}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
  return `{\n${entries.map(([key, item]) => `${next}${JSON.stringify(key)}: ${jsonSource(item, next)}`).join(",\n")}\n${indent}}`;
}

export function oxactConfigSource(config: Record<string, unknown>): string {
  return [
    "// Gerado por `oxact migrate` a partir do next.config. As regras são",
    "// aplicadas em Rust, sem rodar JS. Veja docs/guia/configuracao.md.",
    'import { defineConfig } from "@oxact/vite";',
    "",
    `export default defineConfig(${toSource(config)});`,
    "",
  ].join("\n");
}
