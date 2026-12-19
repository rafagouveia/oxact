// Plugins de assets (Fase 12): imagens, fontes, detecção de hidratação, CSS
// por rota e o relatório que o servidor e o `oxact build` leem
// (`dist/client/.vite/oxact.json`).

import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import type { Plugin, ResolvedConfig } from "vite";
import { scanApp } from "../routes.ts";
import { FONT_PRELOAD_PREFIX, fontCacheDir, transformFonts } from "./fonts.ts";
import { interactivitySignal, moduleId, routeNeedsJs } from "./hydration.ts";
import { headerDimensions, imageMeta } from "./image-meta.ts";
import {
  type AssetOptions,
  type ConfigAssetOptions,
  imageRuntimeConfig,
  imageServiceConfig,
  type ResolvedAssetOptions,
  resolveAssetOptions,
} from "./options.ts";

export const ASSETS_ID = "virtual:oxact/assets";
export const RUNTIME_CONFIG_ID = "virtual:oxact/runtime-config";
export const REPORT_FILE = ".vite/oxact.json";
const IMAGE_CONFIG_FILE = "_oxact/img/config.json";

const IMAGE_IMPORT = /\.(jpe?g|png|webp|gif|avif)$/i;
const RASTER = /\.(jpe?g|png|webp|gif|avif)$/i;
const SOURCE = /\.[cm]?[jt]sx?$/;
const brotli = (data: string | Uint8Array) =>
  brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;

/** O relatório do build (lido pelo servidor, pelo `--analyze` e pelo budgets.mjs). */
export interface AssetReport {
  version: 1;
  inlineCss: number;
  speculation: "prefetch" | "prerender" | false;
  budgets: ResolvedAssetOptions["budgets"];
  /** CSS: bytes em brotli e fontes com preload que ele referencia. */
  css: Record<string, { bytes: number; brotli: number; fonts: string[] }>;
  routes: {
    path: string;
    /** Arquivo da página, relativo à raiz (a chave que o servidor usa). */
    page: string;
    /** `null`: decide o servidor (`hydrate` explícito ou detecção desligada). */
    autoHydrate: boolean | null;
    jsPotential: boolean;
    reason: string | null;
    js: string[];
    css: string[];
    fonts: string[];
    images: string[];
    modules: { id: string; chunk: string; bytes: number }[];
  }[];
  /** Bytes (originais) de cada arquivo do cliente que entra nos totais. */
  files: Record<string, number>;
  warnings: string[];
}

interface State {
  root: string;
  appDir: string;
  command: "build" | "serve";
  publicDir: string;
  frameworkDirs: string[];
  /** Imagens importadas (arquivo absoluto). */
  imports: Set<string>;
  /** `src` de `public/` usados em `<Image>`, por módulo. */
  publicByModule: Map<string, Set<string>>;
  /** Sinal de interação de cada módulo do cliente (`null`: nenhum). */
  signals: Map<string, string | null>;
  warnings: string[];
}

function packageDir(root: string, name: string): string | null {
  try {
    let dir = dirname(realpathSync(createRequire(resolve(root, "package.json")).resolve(name)));
    while (dir !== dirname(dir)) {
      if (existsSync(join(dir, "package.json"))) {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string };
        if (pkg.name === name) return `${moduleId(dir)}/`;
      }
      dir = dirname(dir);
    }
  } catch {}
  return null;
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split("\n").length;
}

/** Arquivos de imagem em `public/` (para o aviso de imagem pesada sem `<Image>`). */
function publicImages(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (RASTER.test(name)) out.push(path);
    }
  };
  walk(dir);
  return out;
}

/**
 * `pluginOptions`: o que veio em `oxact({ ... })`. `fileConfig`: a parte de
 * assets do `oxact.config.ts` (lida depois do `configResolved`). As duas
 * convergem em `resolveAssetOptions` (precedência documentada lá).
 */
export function assetPlugins(
  pluginOptions: AssetOptions,
  appDirOption: string | undefined,
  isRsc: () => boolean,
  fileConfig: () => Promise<ConfigAssetOptions>,
): Plugin[] {
  let options: ResolvedAssetOptions = resolveAssetOptions(pluginOptions);
  const refresh = async () => {
    options = resolveAssetOptions(pluginOptions, await fileConfig());
    return options;
  };
  const state: State = {
    root: process.cwd(),
    appDir: "",
    command: "serve",
    publicDir: "",
    frameworkDirs: [],
    imports: new Set(),
    publicByModule: new Map(),
    signals: new Map(),
    warnings: [],
  };
  let config: ResolvedConfig;
  const rel = (file: string) => relative(state.root, file).split(sep).join("/");
  const imageCache = () => join(fontCacheDir(state.root), "../images-meta");

  // Antes do plugin de assets do Vite: `import foto from "./foto.jpg"` vira
  // `{ src, width, height, blurDataURL }`. `?url`, `?raw` e afins seguem iguais.
  const images: Plugin = {
    name: "oxact:images",
    enforce: "pre",
    load(id) {
      if (id.startsWith("\0") || id.includes("?") || !IMAGE_IMPORT.test(id) || !existsSync(id)) return undefined;
      state.imports.add(id);
      const meta = imageMeta(id, imageCache());
      if (!meta.width || !meta.height) this.warn(`${rel(id)}: não foi possível ler as dimensões`);
      const data = {
        width: meta.width ?? 0,
        height: meta.height ?? 0,
        ...(meta.blurDataURL ? { blurDataURL: meta.blurDataURL, blurWidth: meta.blurWidth, blurHeight: meta.blurHeight } : {}),
      };
      return [
        `import src from ${JSON.stringify(`${id}?url&no-inline`)};`,
        // `toString`: quem já fazia `<img src={foto}>` continua funcionando.
        `export default { src, ...${JSON.stringify(data)}, toString() { return src; } };`,
      ].join("\n");
    },
    transform: {
      order: "pre",
      handler(code, id) {
        if (id.startsWith("\0") || id.includes("/node_modules/") || !SOURCE.test(id.split("?")[0])) return undefined;
        // Só o código do app (o do framework, num monorepo, fica fora da raiz).
        if (!id.startsWith(state.root + "/") || state.frameworkDirs.some((dir) => id.startsWith(dir))) return undefined;
        // `<Image src="/foto.jpg">` com arquivo de public/: entra nas variantes do build.
        for (const match of code.matchAll(/<Image\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|\{\s*["'`]([^"'`$]+)["'`]\s*\})/g)) {
          const src = match[1] ?? match[2] ?? match[3];
          if (src.startsWith("/") && !src.startsWith("//") && RASTER.test(src)) {
            let set = state.publicByModule.get(id);
            if (!set) state.publicByModule.set(id, (set = new Set()));
            set.add(src);
          }
        }
        if (state.command === "build" && this.environment?.config.consumer === "client") {
          for (const match of code.matchAll(/<img\b(?:[^>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*>/g)) {
            const tag = match[0];
            if (!/\bwidth\s*=/.test(tag) || !/\bheight\s*=/.test(tag)) {
              state.warnings.push(
                `${rel(id)}:${lineOf(code, match.index ?? 0)}: <img> sem width e height (causa layout shift): informe as dimensões ou use <Image>`,
              );
            }
          }
        }
        return undefined;
      },
    },
  };

  const fonts: Plugin = {
    name: "oxact:fonts",
    async transform(code, id) {
      if (id.startsWith("\0") || !SOURCE.test(id.split("?")[0])) return undefined;
      const out = await transformFonts(code, id.split("?")[0], fontCacheDir(state.root));
      return out === null ? undefined : { code: out, map: null };
    },
  };

  const analysis: Plugin = {
    name: "oxact:assets",
    config(user) {
      // Fontes nunca viram data URL: o preload e o cache precisam do arquivo.
      if (user.build?.assetsInlineLimit !== undefined) return undefined;
      return {
        build: {
          assetsInlineLimit: (file: string) =>
            /[\\/]rr(?:font|fontx)-[^\\/]+$/.test(file) ? false : undefined,
        },
      };
    },
    configResolved(resolved) {
      config = resolved;
      state.root = resolved.root;
      state.appDir = resolve(resolved.root, appDirOption ?? "app");
      state.command = resolved.command;
      state.publicDir = resolved.publicDir;
      state.frameworkDirs = ["@oxact/router", "@oxact/client"]
        .map((name) => packageDir(resolved.root, name))
        .filter((dir): dir is string => dir !== null);
    },
    async buildStart() {
      await refresh();
    },
    resolveId(id) {
      if (id === ASSETS_ID || id === RUNTIME_CONFIG_ID) return `\0${id}`;
      return undefined;
    },
    async load(id) {
      if (id === `\0${RUNTIME_CONFIG_ID}`) {
        // Em dev a config pode ter mudado desde a partida.
        if (state.command !== "build") await refresh();
        return `globalThis.__OXACT_IMAGES__ = ${JSON.stringify(imageRuntimeConfig(options))};`;
      }
      if (id !== `\0${ASSETS_ID}`) return undefined;
      if (state.command !== "build") return "export default null;";
      const file = resolve(state.root, "dist/client", REPORT_FILE);
      if (!existsSync(file)) return "export default null;";
      const report = JSON.parse(readFileSync(file, "utf8")) as AssetReport;
      // CSS pequeno vai embutido no bundle do servidor, para o inline.
      const inline: Record<string, string> = {};
      for (const [href, css] of Object.entries(report.css)) {
        if (options.inlineCss > 0 && css.brotli <= options.inlineCss) {
          inline[href] = readFileSync(resolve(state.root, "dist/client", href.slice(1)), "utf8");
        }
      }
      const routes: Record<string, { hydrate: boolean | null; reason: string | null }> = {};
      for (const route of report.routes) routes[route.page] = { hydrate: route.autoHydrate, reason: route.reason };
      const css: Record<string, { brotli: number; fonts: string[] }> = {};
      for (const [href, entry] of Object.entries(report.css)) css[href] = { brotli: entry.brotli, fonts: entry.fonts };
      return `export default ${JSON.stringify({
        inlineCss: report.inlineCss,
        speculation: report.speculation,
        routes,
        css,
        inline,
      })};`;
    },
    configureServer(server) {
      server.middlewares.use("/__oxact/images-config", (_req, res) => {
        refresh().then(
          (current) => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(imageServiceConfig(current)));
          },
          (error: unknown) => {
            res.statusCode = 500;
            res.end(String(error));
          },
        );
      });
    },
    transform: {
      order: "post",
      handler(code, id) {
        if (this.environment?.config.consumer !== "client" || state.command !== "build") return undefined;
        if (SOURCE.test(id.split("?")[0]) || id.startsWith("\0")) state.signals.set(id, interactivitySignal(code));
        return undefined;
      },
    },
    generateBundle(_output, bundle) {
      if (this.environment?.config.consumer !== "client" || state.command !== "build") return;
      const report = buildReport(this, bundle, state, options, isRsc());
      // Configuração e lista de imagens do otimizador (lidas pelo Rust).
      const imagesManifest: { config: unknown; images: Record<string, [number, number]> } = {
        config: imageServiceConfig(options),
        images: {},
      };
      for (const asset of Object.values(bundle)) {
        if (asset.type !== "asset" || !RASTER.test(asset.fileName)) continue;
        const original = (asset.originalFileNames ?? []).map((f) => resolve(state.root, f));
        if (!original.some((f) => state.imports.has(f))) continue;
        const dims = headerDimensions(typeof asset.source === "string" ? Buffer.from(asset.source) : asset.source);
        imagesManifest.images[`/${asset.fileName}`] = [dims?.width ?? 0, dims?.height ?? 0];
      }
      const usedPublic = new Set<string>();
      for (const set of state.publicByModule.values()) for (const src of set) usedPublic.add(src);
      for (const src of usedPublic) {
        const file = join(state.publicDir, src.slice(1));
        if (!existsSync(file)) {
          report.warnings.push(`<Image src="${src}">: o arquivo não existe em public/`);
          continue;
        }
        const dims = headerDimensions(readFileSync(file));
        imagesManifest.images[src] = [dims?.width ?? 0, dims?.height ?? 0];
      }
      // Imagem pesada servida sem <Image>.
      for (const file of publicImages(state.publicDir)) {
        const src = `/${relative(state.publicDir, file).split(sep).join("/")}`;
        const size = statSync(file).size;
        if (size > options.images.warnAbove && !usedPublic.has(src)) {
          report.warnings.push(
            `public${src} (${(size / 1024).toFixed(0)} KB) não é usada com <Image>: vai sem redimensionar nem AVIF/WebP`,
          );
        }
      }
      for (const asset of Object.values(bundle)) {
        if (asset.type !== "asset" || !RASTER.test(asset.fileName)) continue;
        const size = typeof asset.source === "string" ? asset.source.length : asset.source.byteLength;
        const original = (asset.originalFileNames ?? []).map((f) => resolve(state.root, f));
        if (size > options.images.warnAbove && !original.some((f) => state.imports.has(f))) {
          report.warnings.push(
            `${asset.fileName} (${(size / 1024).toFixed(0)} KB, de ${original.map(rel).join(", ") || "CSS"}) vai sem otimização: use <Image> com um import estático`,
          );
        }
      }
      report.warnings.unshift(...state.warnings);
      for (const warning of report.warnings) config.logger.warn(`[oxact] ${warning}`);
      this.emitFile({ type: "asset", fileName: IMAGE_CONFIG_FILE, source: JSON.stringify(imagesManifest) });
      this.emitFile({ type: "asset", fileName: REPORT_FILE, source: JSON.stringify(report, null, 2) });
    },
  };

  return [images, fonts, analysis];
}

type Bundle = Parameters<NonNullable<Extract<Plugin["generateBundle"], (...args: never[]) => unknown>>>[1];
type Chunk = Extract<Bundle[string], { type: "chunk" }>;

function buildReport(
  ctx: { getModuleInfo(id: string): { importedIds: readonly string[]; dynamicallyImportedIds: readonly string[] } | null },
  bundle: Bundle,
  state: State,
  options: ResolvedAssetOptions,
  rsc: boolean,
): AssetReport {
  const rel = (file: string) => relative(state.root, file).split(sep).join("/");
  const chunks = Object.values(bundle).filter((c): c is Chunk => c.type === "chunk");
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const byFacade = new Map(chunks.filter((c) => c.facadeModuleId).map((c) => [c.facadeModuleId as string, c]));
  const entry = chunks.find((c) => c.isEntry);
  // O Flight escolhe as referências em runtime. Orce os grupos possíveis, sem
  // incluir import() arbitrário do app nem transformar o orçamento em preload.
  const references = rsc
    ? chunks.filter((c) => c.facadeModuleId?.includes("virtual:vite-rsc/client-references/"))
    : [];
  const files: Record<string, number> = {};
  const sizeOf = (fileName: string) => {
    const item = bundle[fileName];
    if (!item) return 0;
    return item.type === "chunk" ? Buffer.byteLength(item.code) : typeof item.source === "string" ? Buffer.byteLength(item.source) : item.source.byteLength;
  };

  const css: AssetReport["css"] = {};
  for (const item of Object.values(bundle)) {
    if (item.type !== "asset" || !item.fileName.endsWith(".css")) continue;
    const text = typeof item.source === "string" ? item.source : Buffer.from(item.source).toString("utf8");
    const fonts = [...new Set([...text.matchAll(/url\(\s*["']?(\/?assets\/[^"')]*rrfont-[^"')]+\.woff2?)["']?\s*\)/g)].map((m) => `/${m[1].replace(/^\//, "")}`))];
    css[`/${item.fileName}`] = { bytes: Buffer.byteLength(text), brotli: brotli(text), fonts };
  }

  const closure = (start: Chunk[]) => {
    const seen = new Set<string>();
    const visit = (chunk: Chunk | undefined) => {
      if (!chunk || seen.has(chunk.fileName)) return;
      seen.add(chunk.fileName);
      for (const imported of chunk.imports) visit(byFile.get(imported));
    };
    for (const chunk of start) visit(chunk);
    return [...seen].map((f) => byFile.get(f) as Chunk);
  };

  const app = scanApp(state.appDir);
  const rootFiles = [app.rootLayout, app.notFound].filter((f): f is string => Boolean(f));
  const routes: AssetReport["routes"] = [];
  const describe = (
    path: string,
    page: string,
    assetFiles: string[],
    graphFiles: string[],
    serverFile?: string,
    forced?: string,
  ) => {
    const start = [entry, ...assetFiles.map((f) => byFacade.get(moduleId(f)))].filter((c): c is Chunk => Boolean(c));
    const routeChunks = closure([...start, ...references]);
    const js = routeChunks.map((c) => `/${c.fileName}`);
    const cssFiles = [...new Set(routeChunks.flatMap((c) => [...(c.viteMetadata?.importedCss ?? [])]).map((f) => `/${f}`))];
    const fonts = [...new Set(cssFiles.flatMap((f) => css[f]?.fonts ?? []))];
    const images = new Set(
      routeChunks.flatMap((c) => [...(c.viteMetadata?.importedAssets ?? [])]).filter((f) => RASTER.test(f)).map((f) => `/${f}`),
    );
    // `export const hydrate = true | false` no page.server.ts vence a detecção.
    const explicit = serverFile ? /export\s+const\s+hydrate\s*=\s*(true|false)\b/.exec(readFileSync(serverFile, "utf8"))?.[1] : undefined;
    const conditional = rsc && explicit === undefined;
    const reason = conditional
      ? "RSC: depende do Flight (JS potencial dos grupos de cliente)"
      : explicit === "true"
        ? "hydrate = true no page.server"
        : explicit === "false"
          ? null
          : forced && options.autoHydrate
            ? forced
            : options.autoHydrate
            ? routeNeedsJs(graphFiles, (id) => ctx.getModuleInfo(id), state.signals, state.frameworkDirs, rel)
            : "detecção desligada";
    // Imagens de public/ usadas pelos módulos da rota.
    for (const chunk of routeChunks) {
      for (const id of Object.keys(chunk.modules)) for (const src of state.publicByModule.get(id) ?? []) images.add(src);
    }
    for (const file of [...js, ...cssFiles, ...fonts, ...images]) {
      if (files[file] === undefined) {
        const own = sizeOf(file.slice(1));
        files[file] = own || (existsSync(join(state.publicDir, file.slice(1))) ? statSync(join(state.publicDir, file.slice(1))).size : 0);
      }
    }
    routes.push({
      path,
      page,
      autoHydrate: conditional ? null : options.autoHydrate || explicit ? reason !== null : null,
      jsPotential: rsc && explicit !== "false",
      reason,
      js,
      css: cssFiles,
      fonts,
      images: [...images],
      modules: routeChunks.flatMap((c) =>
        Object.entries(c.modules).map(([id, m]) => ({
          id: id.startsWith("\0") ? id.slice(1) : rel(id),
          chunk: c.fileName,
          bytes: m.renderedLength,
        })),
      ),
    });
  };

  // Só páginas: route.ts e sitemap/robots/manifest não mandam HTML nem JS.
  for (const route of app.routes.filter((r) => r.kind === "page")) {
    const levelFiles = route.levels.flatMap((l) => [l.layout, l.loading, l.error]).filter((f): f is string => Boolean(f));
    // `error.tsx` só roda no navegador depois de um erro: não pede JS sozinho.
    const graph = [...route.levels.flatMap((l) => [l.layout, l.loading]), route.page].filter((f): f is string => Boolean(f));
    // Slots (rotas paralelas) trocam de conteúdo na navegação: precisam do router.
    const slots = route.levels.flatMap((l) => l.slots ?? []);
    const slotFiles = slots.map((slot) => slot.default);
    const forced = slots.length ? `slots (${slots.map((slot) => `@${slot.name}`).join(", ")}) precisam do router no navegador` : undefined;
    describe(route.path, rel(route.page), [...rootFiles, ...levelFiles, ...slotFiles, route.page], graph, route.server, forced);
  }
  describe("(não encontrada)", "", rootFiles, rootFiles);

  return {
    version: 1,
    inlineCss: options.inlineCss,
    speculation: options.speculation,
    budgets: options.budgets,
    css,
    routes,
    files,
    warnings: [],
  };
}
