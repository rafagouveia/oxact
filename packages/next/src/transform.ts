// Transformações de código sobre a AST (ESTree do oxc), usadas pelo plugin
// `nextCompat()` e pelo codemod. Nada de regex sobre o código: cada mudança é
// um trecho `[start, end)` de um nó, trocado por texto novo, então o resto do
// arquivo (formatação, comentários) fica como estava.

import { apiInfo, type ApiInfo, isNextModule, moduleInfo } from "./compat.ts";

/** Nó ESTree mínimo. */
export interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * Apaga uma instrução inteira: a linha dela e, se houver, a linha em branco
 * que vem depois (para não sobrar um buraco de linhas vazias).
 */
export function removeStatement(code: string, start: number, end: number): Edit {
  let stop = end;
  if (code[stop] === "\n") stop++;
  else if (code[stop] === "\r" && code[stop + 1] === "\n") stop += 2;
  let probe = stop;
  while (code[probe] === " " || code[probe] === "\t") probe++;
  if (code[probe] === "\n") stop = probe + 1;
  return { start, end: stop, text: "" };
}

/** Aplica as edições (sem sobreposição) de trás para frente. */
export function applyEdits(code: string, edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = code;
  let limit = Number.POSITIVE_INFINITY;
  for (const edit of sorted) {
    if (edit.end > limit) throw new Error(`edições sobrepostas em ${edit.start}..${edit.end}`);
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    limit = edit.start;
  }
  return out;
}

export interface ImportedName {
  kind: "default" | "named" | "namespace";
  /** Nome exportado (`default` no import padrão, `*` no namespace). */
  imported: string;
  local: string;
  typeOnly: boolean;
}

export interface NextImport {
  node: Node;
  source: string;
  names: ImportedName[];
  /** `import "next/..."` sem nomes. */
  sideEffect: boolean;
}

function nameOf(node: Node | undefined): string {
  if (!node) return "";
  if (node.type === "Identifier") return node.name as string;
  return String(node.value);
}

/** Os `import ... from "next/..."` do módulo. */
export function nextImports(program: { body: Node[] }): NextImport[] {
  const out: NextImport[] = [];
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration") continue;
    const source = (node.source as Node).value as string;
    if (!isNextModule(source)) continue;
    const declarationType = node.importKind === "type";
    const specifiers = (node.specifiers as Node[] | null) ?? [];
    const names = specifiers.map((specifier): ImportedName => {
      const typeOnly = declarationType || specifier.importKind === "type";
      if (specifier.type === "ImportDefaultSpecifier") {
        return { kind: "default", imported: "default", local: nameOf(specifier.local as Node), typeOnly };
      }
      if (specifier.type === "ImportNamespaceSpecifier") {
        return { kind: "namespace", imported: "*", local: nameOf(specifier.local as Node), typeOnly };
      }
      return { kind: "named", imported: nameOf(specifier.imported as Node), local: nameOf(specifier.local as Node), typeOnly };
    });
    out.push({ node, source, names, sideEffect: specifiers.length === 0 });
  }
  return out;
}

export interface Problem {
  /** Posição no código. */
  start: number;
  message: string;
}

/** Imports de APIs `next/*` que não são suportadas (o plugin falha o build com elas). */
export function unsupportedImports(imports: NextImport[]): Problem[] {
  const problems: Problem[] = [];
  for (const entry of imports) {
    const found = moduleInfo(entry.source);
    if (!found || found.info.status === "no") {
      problems.push({ start: entry.node.start, message: unsupportedSuggestion(entry.source, found?.info.note) });
      continue;
    }
    for (const name of entry.names) {
      if (name.kind === "namespace" || name.typeOnly) continue;
      const api = apiInfo(found.info, name.imported);
      if (!api) {
        problems.push({ start: entry.node.start, message: `${label(entry.source, name.imported)} não existe na camada de compatibilidade do oxact` });
      } else if (api.status === "no") {
        problems.push({ start: entry.node.start, message: `${label(entry.source, name.imported)} não é suportado no oxact. ${api.note ?? ""}`.trim() });
      }
    }
  }
  return problems;
}

function label(source: string, name: string): string {
  return name === "default" ? `o import padrão de ${source}` : `${name} (de ${source})`;
}

function unsupportedSuggestion(source: string, note: string | undefined): string {
  return note ? `${source} não é suportado no oxact. ${note}` : `${source}: módulo interno ou desconhecido do Next, sem equivalente no oxact`;
}

// ---------------------------------------------------------------------------
// Fontes: next/font/google e next/font/local → googleFont/localFont
// ---------------------------------------------------------------------------

const GOOGLE = new Set(["next/font/google", "@next/font/google"]);
const LOCAL = new Set(["next/font/local", "@next/font/local"]);
export const NATIVE_FONT_MODULE = "@oxact/client/font";

export interface FontTransform {
  edits: Edit[];
  /** Avisos (opção ignorada, chamada que não deu para converter). */
  warnings: string[];
  /** Quantas chamadas foram convertidas. */
  calls: number;
}

/** `Roboto_Mono` → `Roboto Mono` (o nome do export no Next). */
export function googleFamily(exportName: string): string {
  return exportName.replace(/_/g, " ");
}

function walk(node: unknown, visit: (node: Node, parent: Node | null) => void, parent: Node | null = null) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, parent);
    return;
  }
  const current = node as Node;
  if (typeof current.type !== "string") return;
  visit(current, parent);
  for (const key of Object.keys(current)) {
    if (key === "type" || key === "start" || key === "end" || key === "range" || key === "loc") continue;
    const value = current[key];
    if (value && typeof value === "object") walk(value, visit, current);
  }
}

export { walk as walkAst };

function propertyKey(property: Node): string | undefined {
  if (property.type !== "Property" || property.computed) return undefined;
  return nameOf(property.key as Node);
}

/** Converte as opções de uma fonte do Google: `weight` → `weights`, `style` → `styles`. */
function googleOptions(code: string, options: Node | undefined, warnings: string[], where: string): string {
  if (!options) return "{}";
  if (options.type !== "ObjectExpression") return code.slice(options.start, options.end);
  const parts: string[] = [];
  for (const property of options.properties as Node[]) {
    const key = propertyKey(property);
    const text = code.slice(property.start, property.end);
    if (!key) {
      parts.push(text);
      continue;
    }
    const value = property.value as Node;
    const valueText = code.slice(value.start, value.end);
    if (key === "weight") {
      parts.push(value.type === "Literal" && value.value !== "variable" ? `weights: [${valueText}]` : `weights: ${valueText}`);
    } else if (key === "style") {
      parts.push(value.type === "Literal" ? `styles: [${valueText}]` : `styles: ${valueText}`);
    } else if (key === "axes") {
      warnings.push(`${where}: \`axes\` ignorado (a fonte variável vem inteira)`);
    } else {
      parts.push(text);
    }
  }
  return `{ ${parts.join(", ")} }`;
}

function localOptions(code: string, options: Node | undefined, warnings: string[], where: string): string {
  if (!options) return "{}";
  if (options.type !== "ObjectExpression") return code.slice(options.start, options.end);
  const parts: string[] = [];
  for (const property of options.properties as Node[]) {
    const key = propertyKey(property);
    if (key === "declarations") {
      warnings.push(`${where}: \`declarations\` ignorado`);
      continue;
    }
    parts.push(code.slice(property.start, property.end));
  }
  return `{ ${parts.join(", ")} }`;
}

/** Linha e coluna (1-based) de uma posição. */
export function position(code: string, offset: number): string {
  let line = 1;
  let column = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) {
      line++;
      column = 1;
    } else column++;
  }
  return `${line}:${column}`;
}

/**
 * Troca `import { Inter } from "next/font/google"` + `Inter({...})` por
 * `import { googleFont } from "@oxact/client/font"` +
 * `googleFont("Inter", {...})` (e o mesmo para `next/font/local`).
 */
export function transformFonts(code: string, program: { body: Node[] }, file = "arquivo"): FontTransform {
  const edits: Edit[] = [];
  const warnings: string[] = [];
  const families = new Map<string, string>();
  const locals = new Set<string>();
  const imports: Node[] = [];
  for (const entry of nextImports(program)) {
    if (GOOGLE.has(entry.source)) {
      imports.push(entry.node);
      for (const name of entry.names) {
        if (name.typeOnly) continue;
        if (name.kind === "named") families.set(name.local, googleFamily(name.imported));
        else warnings.push(`${file}: import ${name.kind === "default" ? "padrão" : "namespace"} de ${entry.source} não convertido (use import { Família })`);
      }
    } else if (LOCAL.has(entry.source)) {
      imports.push(entry.node);
      for (const name of entry.names) if (name.kind === "default" && !name.typeOnly) locals.add(name.local);
    }
  }
  if (imports.length === 0) return { edits, warnings, calls: 0 };

  let calls = 0;
  let usesGoogle = false;
  let usesLocal = false;
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as Node;
    if (callee.type !== "Identifier") return;
    const name = callee.name as string;
    const args = node.arguments as Node[];
    const where = `${file}:${position(code, node.start)}`;
    if (families.has(name)) {
      const family = families.get(name) as string;
      edits.push({ start: node.start, end: node.end, text: `googleFont(${JSON.stringify(family)}, ${googleOptions(code, args[0], warnings, where)})` });
      usesGoogle = true;
      calls++;
    } else if (locals.has(name)) {
      edits.push({ start: node.start, end: node.end, text: `localFont(${localOptions(code, args[0], warnings, where)})` });
      usesLocal = true;
      calls++;
    }
  });

  const names = [usesGoogle ? "googleFont" : null, usesLocal ? "localFont" : null].filter(Boolean);
  imports.forEach((node, index) => {
    if (index === 0 && names.length > 0) {
      edits.push({ start: node.start, end: node.end, text: `import { ${names.join(", ")} } from "${NATIVE_FONT_MODULE}";` });
    } else {
      const removal = removeStatement(code, node.start, node.end);
      // Só a linha do import (a linha em branco seguinte separa outra coisa).
      edits.push({ ...removal, end: Math.min(removal.end, code.indexOf("\n", node.end) + 1 || removal.end) });
    }
  });
  return { edits, warnings, calls };
}

// ---------------------------------------------------------------------------
// Imports next/* → API nativa ou camada de compatibilidade (codemod)
// ---------------------------------------------------------------------------

export interface ImportRewrite {
  edits: Edit[];
  /** O que cada nome virou, para o relatório. */
  items: { source: string; name: string; api: ApiInfo | undefined; target: string | null }[];
}

function specifier(imported: string, local: string): string {
  return imported === local ? imported : `${imported} as ${local}`;
}

/**
 * Reescreve os imports `next/*`: o que tem equivalente nativo vai para o
 * módulo nativo; o resto, para `@oxact/next/*`. O que não é suportado
 * fica como está (o plugin falha o build com a sugestão).
 */
export function rewriteNextImports(program: { body: Node[] }): ImportRewrite {
  const edits: Edit[] = [];
  const items: ImportRewrite["items"] = [];
  for (const entry of nextImports(program)) {
    if (GOOGLE.has(entry.source) || LOCAL.has(entry.source)) continue;
    const found = moduleInfo(entry.source);
    if (!found || found.info.status === "no" || !found.info.compat) {
      items.push({ source: entry.source, name: "*", api: found ? { status: "no", note: found.info.note, noteEn: found.info.noteEn } : undefined, target: null });
      continue;
    }
    const compat = found.info.compat;
    if (entry.sideEffect) {
      edits.push({ start: entry.node.start, end: entry.node.end, text: `import "${compat}";` });
      continue;
    }
    // Módulo de destino → { valores, tipos, padrão, namespace, nomes que ficam }.
    const groups = new Map<string, { values: string[]; types: string[]; default?: string; namespace?: string }>();
    const keep: ImportedName[] = [];
    const group = (module: string) => {
      let value = groups.get(module);
      if (!value) {
        value = { values: [], types: [] };
        groups.set(module, value);
      }
      return value;
    };
    for (const name of entry.names) {
      if (name.kind === "namespace") {
        group(compat).namespace = name.local;
        items.push({ source: entry.source, name: "*", api: { status: found.info.status }, target: compat });
        continue;
      }
      const api = apiInfo(found.info, name.imported);
      if (!api || api.status === "no") {
        keep.push(name);
        items.push({ source: entry.source, name: name.imported, api, target: null });
        continue;
      }
      if (api.native) {
        const target = group(api.native.module);
        (name.typeOnly || api.type ? target.types : target.values).push(specifier(api.native.name, name.local));
        items.push({ source: entry.source, name: name.imported, api, target: api.native.module });
      } else {
        const target = group(compat);
        if (name.kind === "default") target.default = name.local;
        else (name.typeOnly || api.type ? target.types : target.values).push(specifier(name.imported, name.local));
        items.push({ source: entry.source, name: name.imported, api, target: compat });
      }
    }
    const lines: string[] = [];
    for (const [module, value] of groups) {
      if (value.namespace) lines.push(`import * as ${value.namespace} from "${module}";`);
      const head = value.default ? [value.default] : [];
      if (value.values.length > 0 || head.length > 0) {
        const braces = value.values.length > 0 ? `{ ${value.values.join(", ")} }` : "";
        lines.push(`import ${[...head, braces].filter(Boolean).join(", ")} from "${module}";`);
      }
      if (value.types.length > 0) lines.push(`import type { ${value.types.join(", ")} } from "${module}";`);
    }
    if (keep.length > 0) {
      const defaults = keep.filter((name) => name.kind === "default").map((name) => name.local);
      const named = keep.filter((name) => name.kind === "named").map((name) => specifier(name.imported, name.local));
      const braces = named.length > 0 ? `{ ${named.join(", ")} }` : "";
      lines.push(`import ${[...defaults, braces].filter(Boolean).join(", ")} from "${entry.source}";`);
    }
    edits.push({ start: entry.node.start, end: entry.node.end, text: lines.join("\n") });
  }
  return { edits, items };
}
