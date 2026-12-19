// `googleFont()` e `localFont()` (`@oxact/client/font`), no build.
//
// A chamada é trocada no código por um objeto literal (`className`, `style`,
// `variable`) e ganha um `import` de um CSS gerado com os `@font-face`. O CSS
// e os arquivos ficam em `node_modules/.cache/oxact/fonts`, e o Vite os
// trata como qualquer CSS: hash no nome, servidos do próprio domínio,
// imutáveis, e no CSS da rota que importou a fonte (o preload segue a rota).
//
// Google Fonts é baixado só no build (ou no primeiro `dev`), nunca em runtime.
// Sem internet, vale o que já estiver no cache; se não houver, o erro sugere
// `localFont`.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseAst } from "vite";
import { fallbackOverrides, fontMetrics, SYSTEM_FALLBACKS } from "./font-metrics.ts";

export const FONT_MODULES = new Set(["@oxact/client/font", "@oxact/router/font"]);
/** Prefixo dos arquivos de fonte com preload (`rrfontx-`: sem preload). */
export const FONT_PRELOAD_PREFIX = "rrfont-";

// Navegador moderno: o Google responde com woff2 e um bloco por subset.
const GOOGLE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface FontCommon {
  display?: "auto" | "block" | "swap" | "fallback" | "optional";
  /** Nome da variável CSS (ex.: `--font-inter`): gera a classe `variable`. */
  variable?: string;
  /** Famílias depois da fallback ajustada. */
  fallback?: string[];
  /** Fallback com métricas ajustadas (padrão: Arial; `false` desliga). */
  adjustFontFallback?: boolean | "Arial" | "Times New Roman";
  /** Preload nas rotas que usam a fonte (padrão: sim). */
  preload?: boolean;
}

export interface GoogleFontOptions extends FontCommon {
  weights?: (number | string)[] | "variable";
  styles?: ("normal" | "italic")[];
  subsets?: string[];
}

export interface LocalFontSource {
  path: string;
  weight?: string;
  style?: string;
}

export interface LocalFontOptions extends FontCommon {
  src: string | LocalFontSource[];
  weight?: string;
  style?: string;
  /** Nome da família (padrão: o nome do arquivo). */
  family?: string;
}

export interface FontResult {
  className: string;
  style: { fontFamily: string; fontWeight?: number; fontStyle?: string };
  variable: string;
}

interface Face {
  file: string;
  format: string;
  weight: string;
  style: string;
  unicodeRange?: string;
}

// Nós ESTree mínimos.
interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function literal(node: Node, file: string): unknown {
  switch (node.type) {
    case "Literal":
      return node.value;
    case "TemplateLiteral":
      if ((node.expressions as Node[]).length === 0) {
        return (node.quasis as { value: { cooked: string } }[])[0].value.cooked;
      }
      break;
    case "UnaryExpression":
      if (node.operator === "-") return -(literal(node.argument as Node, file) as number);
      break;
    case "ArrayExpression":
      return (node.elements as Node[]).map((e) => literal(e, file));
    case "ObjectExpression": {
      const out: Record<string, unknown> = {};
      for (const property of node.properties as Node[]) {
        if (property.type !== "Property" || property.computed) break;
        const key = property.key as Node;
        const name = key.type === "Identifier" ? (key.name as string) : String(key.value);
        out[name] = literal(property.value as Node, file);
      }
      if (Object.keys(out).length === (node.properties as Node[]).length) return out;
      break;
    }
  }
  throw new Error(`${file}: as opções de googleFont()/localFont() precisam ser literais (o build as lê sem executar o código)`);
}

function walk(node: unknown, visit: (node: Node) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  const n = node as Node;
  if (typeof n.type === "string") visit(n);
  for (const key in n) {
    if (key === "type" || key === "start" || key === "end") continue;
    const value = n[key];
    if (value && typeof value === "object") walk(value, visit);
  }
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function fontCacheDir(root: string): string {
  const nodeModules = join(root, "node_modules");
  return existsSync(nodeModules) ? join(nodeModules, ".cache/oxact/fonts") : join(root, ".oxact-cache/fonts");
}

function writeIfChanged(file: string, content: string | Uint8Array) {
  if (existsSync(file)) {
    const current = readFileSync(file);
    if (Buffer.compare(current, Buffer.from(content)) === 0) return;
  }
  writeFileSync(file, content);
}

async function download(url: string, cacheFile: string, accept: string): Promise<Buffer> {
  if (existsSync(cacheFile)) return readFileSync(cacheFile);
  let response: Response;
  try {
    response = await fetch(url, { headers: { "user-agent": GOOGLE_UA, accept } });
  } catch (error) {
    throw new Error(
      `não foi possível baixar ${url} (${(error as Error).message}). Sem internet no build? ` +
        "Rode o build uma vez com rede (o arquivo fica em cache) ou use localFont({ src }) com o arquivo no projeto.",
    );
  }
  if (!response.ok) throw new Error(`${url} respondeu ${response.status}: confira o nome da família, os pesos e os estilos`);
  const body = Buffer.from(await response.arrayBuffer());
  writeFileSync(cacheFile, body);
  return body;
}

function googleUrl(family: string, options: GoogleFontOptions): string {
  const styles = options.styles?.length ? options.styles : ["normal"];
  const weights = options.weights ?? "variable";
  const range = weights === "variable" ? ["100..900"] : weights.map(String);
  const italic = styles.includes("italic");
  const axes = italic
    ? `ital,wght@${styles.flatMap((s) => range.map((w) => `${s === "italic" ? 1 : 0},${w}`)).sort().join(";")}`
    : `wght@${range.join(";")}`;
  return `https://fonts.googleapis.com/css2?family=${family.trim().replace(/ +/g, "+")}:${axes}&display=${options.display ?? "swap"}`;
}

async function googleFaces(family: string, options: GoogleFontOptions, cacheDir: string): Promise<Face[]> {
  const url = googleUrl(family, options);
  const css = (await download(url, join(cacheDir, `google-${hashOf(url).slice(0, 16)}.css`), "text/css")).toString("utf8");
  const subsets = options.subsets?.length ? options.subsets : ["latin"];
  const faces: Face[] = [];
  const preload = options.preload !== false;
  for (const match of css.matchAll(/\/\*\s*([\w-]+)\s*\*\/\s*@font-face\s*\{([^}]*)\}/g)) {
    const [, subset, block] = match;
    if (!subsets.includes(subset)) continue;
    const prop = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1].trim();
    const src = /url\(([^)]+)\)/.exec(block)?.[1];
    if (!src) continue;
    const weight = prop("font-weight") ?? "400";
    const style = prop("font-style") ?? "normal";
    const name = `${preload ? FONT_PRELOAD_PREFIX : "rrfontx-"}${slug(family)}-${subset}-${slug(weight)}-${style}-${hashOf(src).slice(0, 8)}.woff2`;
    const file = join(cacheDir, name);
    await download(src, file, "font/woff2");
    faces.push({ file, format: "woff2", weight, style, unicodeRange: prop("unicode-range") });
  }
  if (faces.length === 0) {
    const found = [...css.matchAll(/\/\*\s*([\w-]+)\s*\*\//g)].map((m) => m[1]);
    throw new Error(`googleFont("${family}"): nenhum dos subsets ${JSON.stringify(subsets)} existe (há: ${[...new Set(found)].join(", ")})`);
  }
  return faces;
}

const FORMATS: Record<string, string> = { ".woff2": "woff2", ".woff": "woff", ".ttf": "truetype", ".otf": "opentype" };

function localFaces(options: LocalFontOptions, importer: string, cacheDir: string): Face[] {
  const sources: LocalFontSource[] =
    typeof options.src === "string" ? [{ path: options.src, weight: options.weight, style: options.style }] : options.src;
  const preload = options.preload !== false;
  return sources.map((source) => {
    const original = resolve(dirname(importer), source.path);
    if (!existsSync(original)) throw new Error(`localFont: ${source.path} não encontrado (relativo a ${importer})`);
    const ext = extname(original).toLowerCase();
    const format = FORMATS[ext];
    if (!format) throw new Error(`localFont: formato de ${source.path} não suportado (use woff2, woff, ttf ou otf)`);
    const bytes = readFileSync(original);
    // Cópia com prefixo conhecido: o servidor reconhece a fonte para o preload.
    const name = `${preload ? FONT_PRELOAD_PREFIX : "rrfontx-"}${slug(basename(original, ext))}-${hashOf(bytes.toString("base64")).slice(0, 8)}${ext}`;
    const file = join(cacheDir, name);
    if (!existsSync(file)) copyFileSync(original, file);
    return { file, format, weight: source.weight ?? options.weight ?? "400", style: source.style ?? options.style ?? "normal" };
  });
}

function quote(family: string): string {
  return /^[\w-]+$/.test(family) && !/^\d/.test(family) ? family : `'${family.replace(/'/g, "\\'")}'`;
}

/** Gera o CSS da fonte e devolve o caminho dele e o objeto da chamada. */
export async function generateFont(
  kind: "googleFont" | "localFont",
  args: unknown[],
  importer: string,
  cacheDir: string,
): Promise<{ cssFile: string; result: FontResult }> {
  mkdirSync(cacheDir, { recursive: true });
  let family: string;
  let options: FontCommon;
  let faces: Face[];
  if (kind === "googleFont") {
    family = String(args[0]);
    options = (args[1] ?? {}) as GoogleFontOptions;
    faces = await googleFaces(family, options as GoogleFontOptions, cacheDir);
  } else {
    const local = (args[0] ?? {}) as LocalFontOptions;
    if (!local.src) throw new Error(`${importer}: localFont({ src }) precisa de src`);
    const first = typeof local.src === "string" ? local.src : local.src[0]?.path;
    family = local.family ?? basename(first, extname(first));
    options = local;
    faces = localFaces(local, importer, cacheDir);
  }
  const id = hashOf({ kind, family, options, faces: faces.map((f) => basename(f.file)) }).slice(0, 6);
  const name = `__${family.replace(/[^\w]/g, "_")}_${id}`;
  const fallbackName = `__${family.replace(/[^\w]/g, "_")}_Fallback_${id}`;
  const display = options.display ?? "swap";

  const rel = (file: string) => {
    const path = relative(cacheDir, file).split(sep).join("/");
    return path.startsWith(".") ? path : `./${path}`;
  };
  const css: string[] = [];
  for (const face of faces) {
    css.push(
      "@font-face {",
      `  font-family: '${name}';`,
      `  font-style: ${face.style};`,
      `  font-weight: ${face.weight};`,
      `  font-display: ${display};`,
      `  src: url("${rel(face.file)}") format("${face.format}");`,
      ...(face.unicodeRange ? [`  unicode-range: ${face.unicodeRange};`] : []),
      "}",
    );
  }
  const adjust = options.adjustFontFallback ?? "Arial";
  const families = [`'${name}'`];
  if (adjust !== false) {
    const system = adjust === true ? "Arial" : adjust;
    // Métricas da face principal: a de peso 400 normal (ou a primeira), no subset latin.
    const main =
      faces.find((f) => f.style === "normal" && /-latin-(?!ext)/.test(basename(f.file)) && /^(400|100 900)/.test(f.weight)) ??
      faces.find((f) => f.style === "normal") ??
      faces[0];
    try {
      const o = fallbackOverrides(fontMetrics(readFileSync(main.file)), SYSTEM_FALLBACKS[system]);
      css.push(
        "@font-face {",
        `  font-family: '${fallbackName}';`,
        `  src: local("${system}");`,
        `  ascent-override: ${o.ascentOverride};`,
        `  descent-override: ${o.descentOverride};`,
        `  line-gap-override: ${o.lineGapOverride};`,
        `  size-adjust: ${o.sizeAdjust};`,
        "}",
      );
      families.push(`'${fallbackName}'`);
    } catch (error) {
      console.warn(`[oxact] ${family}: sem fallback ajustada (${(error as Error).message})`);
    }
  }
  for (const extra of options.fallback ?? []) families.push(quote(extra));
  const stack = families.join(", ");
  const weights = [...new Set(faces.map((f) => f.weight))];
  const styles = [...new Set(faces.map((f) => f.style))];
  const fontWeight = weights.length === 1 && /^\d+$/.test(weights[0]) ? Number(weights[0]) : undefined;
  const fontStyle = styles.length === 1 ? styles[0] : undefined;
  const className = `__className_${id}`;
  css.push(
    `.${className} {`,
    `  font-family: ${stack};`,
    ...(fontWeight ? [`  font-weight: ${fontWeight};`] : []),
    ...(fontStyle ? [`  font-style: ${fontStyle};`] : []),
    "}",
  );
  let variable = "";
  if (options.variable) {
    if (!/^--[\w-]+$/.test(options.variable)) throw new Error(`variable: "${options.variable}" precisa começar com --`);
    variable = `__variable_${id}`;
    css.push(`.${variable} {`, `  ${options.variable}: ${stack};`, "}");
  }
  const cssFile = join(cacheDir, `font-${slug(family)}-${id}.css`);
  writeIfChanged(cssFile, `${css.join("\n")}\n`);
  return {
    cssFile,
    result: {
      className,
      style: { fontFamily: stack, ...(fontWeight ? { fontWeight } : {}), ...(fontStyle ? { fontStyle } : {}) },
      variable,
    },
  };
}

/** Troca as chamadas de `googleFont`/`localFont` por objetos e importa o CSS. */
export async function transformFonts(code: string, id: string, cacheDir: string): Promise<string | null> {
  if (!/@oxact\/(?:client|router)\/font/.test(code)) return null;
  const program = parseAst(code) as unknown as { body: Node[] };
  const locals = new Map<string, "googleFont" | "localFont">();
  // Imports que só trazem googleFont/localFont somem: o módulo de runtime não vai junto.
  const removable: Node[] = [];
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || !FONT_MODULES.has((node.source as Node).value as string)) continue;
    let onlyFonts = true;
    for (const specifier of node.specifiers as Node[]) {
      const imported = specifier.type === "ImportSpecifier" ? ((specifier.imported as Node).name as string) : "";
      if (imported === "googleFont" || imported === "localFont") locals.set((specifier.local as Node).name as string, imported);
      else onlyFonts = false;
    }
    if (onlyFonts && (node.specifiers as Node[]).length > 0) removable.push(node);
  }
  if (locals.size === 0) return null;
  const calls: Node[] = [];
  walk(program, (node) => {
    if (node.type === "CallExpression" && (node.callee as Node).type === "Identifier" && locals.has((node.callee as Node).name as string)) {
      calls.push(node);
    }
  });
  if (calls.length === 0) return null;
  const edits: { start: number; end: number; text: string }[] = removable.map((n) => ({ start: n.start, end: n.end, text: "" }));
  const imports: string[] = [];
  for (const call of calls.sort((a, b) => a.start - b.start)) {
    const kind = locals.get((call.callee as Node).name as string) as "googleFont" | "localFont";
    const args = (call.arguments as Node[]).map((arg) => literal(arg, id));
    const { cssFile, result } = await generateFont(kind, args, id, cacheDir);
    imports.push(`import ${JSON.stringify(cssFile.split(sep).join("/"))};`);
    edits.push({ start: call.start, end: call.end, text: JSON.stringify(result) });
  }
  let out = code;
  for (const edit of edits.sort((a, b) => b.start - a.start)) out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  return `${imports.join("\n")}\n${out}`;
}
