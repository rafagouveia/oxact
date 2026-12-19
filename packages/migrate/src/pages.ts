// `page.tsx` do Next → `page.tsx` + `page.server.ts` do oxact.
//
// - `generateStaticParams`, `generateMetadata`, `generateViewport` e a config
//   de segmento (`dynamic`, `dynamicParams`) vão para o `page.server.ts`, com
//   os imports e funções de que precisam (o navegador nunca importa esse
//   arquivo). `export const revalidate = N` vira `export const cache = { revalidate: N }`.
// - No modo SSR, a página `async` (Server Component que busca dados) vira um
//   `loader` no `page.server.ts`, e a página recebe os dados em `data`. No
//   modo RSC (`rsc: true`), fica como está.

import { bindingNames, literalValue, type Node, parse, type Program, references, walk, withoutType } from "./ast.ts";
import { closure, importSubset, importWithout, topLevel, type TopLevel, unusedAfterMove } from "./modules.ts";
import { applyEdits, type Edit, removeStatement } from "@oxact/next/transform";
import type { Report } from "./report.ts";

const MOVED_FUNCTIONS = new Set(["generateStaticParams", "generateMetadata", "generateViewport"]);
const SEGMENT = new Set(["revalidate", "dynamic", "dynamicParams", "fetchCache", "runtime", "preferredRegion", "maxDuration", "experimental_ppr"]);
const ONE_YEAR = 31_536_000;

export interface SplitOptions {
  rsc: boolean;
  /** Arquivo JS (sem tipos no `page.server`). */
  js: boolean;
}

export interface SplitResult {
  page: string;
  /** Conteúdo do `page.server.(ts|js)`, ou `null` se não há o que mover. */
  server: string | null;
}

function isDirective(program: Program, value: string): boolean {
  return program.body.some((node) => node.type === "ExpressionStatement" && node.directive === value);
}

/** `export const x = ...` de um nome só. */
function exportedConst(node: Node): { name: string; init: Node | undefined } | null {
  if (node.type !== "ExportNamedDeclaration") return null;
  const declaration = node.declaration as Node | null;
  if (!declaration || declaration.type !== "VariableDeclaration") return null;
  const declarators = declaration.declarations as Node[];
  if (declarators.length !== 1 || (declarators[0].id as Node).type !== "Identifier") return null;
  return { name: (declarators[0].id as Node).name as string, init: declarators[0].init as Node | undefined };
}

/** `export (async) function name` ou `export const name = (async) () => ...`. */
function exportedFunctionName(node: Node): string | null {
  if (node.type !== "ExportNamedDeclaration") return null;
  const declaration = node.declaration as Node | null;
  if (declaration?.type === "FunctionDeclaration") return ((declaration.id as Node).name as string) ?? null;
  const constant = exportedConst(node);
  if (constant?.init && /Function/.test(constant.init.type)) return constant.name;
  return null;
}

/** Tem `return` fora de funções internas? */
function hasReturn(node: unknown, top = true): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((item) => hasReturn(item, top));
  const current = node as Node;
  if (typeof current.type !== "string") return false;
  if (current.type === "ReturnStatement") return true;
  if (!top && /Function/.test(current.type)) return false;
  for (const key of Object.keys(current)) {
    if (key === "type" || key === "start" || key === "end") continue;
    const value = current[key];
    if (value && typeof value === "object" && hasReturn(value, false)) return true;
  }
  return false;
}

function hasJsx(node: Node | Node[]): boolean {
  let found = false;
  walk(node, (current) => {
    if (current.type === "JSXElement" || current.type === "JSXFragment") found = true;
  });
  return found;
}

/** A função do `export default` (declarada ali ou por nome). */
function defaultFunction(program: Program): { fn: Node; statement: Node } | null {
  const statement = program.body.find((node) => node.type === "ExportDefaultDeclaration");
  if (!statement) return null;
  let fn = statement.declaration as Node;
  let holder = statement;
  if (fn.type === "Identifier") {
    const name = fn.name as string;
    for (const node of program.body) {
      const declaration = node.type === "ExportNamedDeclaration" ? (node.declaration as Node | null) : node;
      if (!declaration) continue;
      if (declaration.type === "FunctionDeclaration" && (declaration.id as Node | null)?.name === name) {
        fn = declaration;
        holder = node;
      } else if (declaration.type === "VariableDeclaration") {
        for (const declarator of declaration.declarations as Node[]) {
          if ((declarator.id as Node).type === "Identifier" && (declarator.id as Node).name === name && declarator.init) {
            fn = declarator.init as Node;
            holder = node;
          }
        }
      }
    }
  }
  if (!/Function/.test(fn.type)) return null;
  return { fn, statement: holder };
}

function segmentConfig(
  name: string,
  init: Node | undefined,
  file: string,
  report: Report,
  rsc: boolean,
): string | null | undefined {
  const value = literalValue(init);
  const text = value.ok ? value.value : undefined;
  switch (name) {
    case "revalidate":
      if (text === 0) {
        report.change(file, "revalidate = 0 removido: no oxact a página já é dinâmica por padrão");
        return null;
      }
      if (text === false) {
        report.auto(file, "revalidate = false → export const cache = { revalidate: 31536000 } no page.server");
        return `export const cache = { revalidate: ${ONE_YEAR} };`;
      }
      if (typeof text === "number") {
        report.auto(file, `revalidate = ${text} → export const cache = { revalidate: ${text} } no page.server (ISR em Rust)`);
        return `export const cache = { revalidate: ${text} };`;
      }
      report.manual(file, "revalidate com valor não literal: defina `export const cache = { revalidate: N }` no page.server");
      return null;
    case "dynamic":
      if (text === "force-static" || text === "force-dynamic") {
        report.auto(file, `dynamic = "${text}" → page.server`);
        return `export const dynamic = "${text}";`;
      }
      if (text === "auto") return null;
      if (text === "error") {
        report.change(file, 'dynamic = "error" → "force-static" (o build não falha se a página ler a requisição; ela só fica fora do ISR)');
        return 'export const dynamic = "force-static";';
      }
      report.manual(file, "dynamic com valor não literal: use \"force-static\" ou \"force-dynamic\" no page.server");
      return null;
    case "dynamicParams":
      report.auto(file, "dynamicParams → page.server");
      return `export const dynamicParams = ${text === false ? "false" : "true"};`;
    case "experimental_ppr":
      if (text !== true) return null;
      if (rsc) {
        report.manual(file, "experimental_ppr: no modo RSC, PPR é erro de build; a página fica sem PPR (tire o rsc: true para usar)");
        return null;
      }
      report.auto(file, "experimental_ppr = true → export const ppr = true no page.server (o shell sai do cache do Rust)");
      report.change(file, "PPR: ler a requisição fora de um <Suspense>/<Dynamic> é erro de build, e o loader roda no prerender (sem headers() nem cookies())");
      return "export const ppr = true;";
    case "runtime":
      if (text === "edge") report.change(file, 'runtime = "edge" removido: o oxact tem um runtime só (V8 com APIs Web, como o edge)');
      return null;
    case "fetchCache":
      report.change(file, "fetchCache removido: o oxact não cacheia fetch (use cache.wrap)");
      return null;
    default:
      report.change(file, `${name} removido: sem equivalente no oxact`);
      return null;
  }
}

/** O texto do `page.server` para os imports e declarações de uma closure. */
function closureText(code: string, items: TopLevel[], needed: ReturnType<typeof closure>): string[] {
  const lines: string[] = [];
  for (const item of items) {
    if (!item.import) continue;
    const names = needed.imports.get(item.node);
    if (!names) continue;
    const text = importSubset(code, item.node, names);
    if (text) lines.push(text);
  }
  return lines;
}

export function splitPage(code: string, file: string, options: SplitOptions, report: Report): SplitResult {
  const program = parse(code, file);
  if (isDirective(program, "use client")) {
    // Página de cliente: no Next ela não pode exportar metadata nem config de servidor.
    return { page: code, server: null };
  }
  const items = topLevel(program);
  const edits: Edit[] = [];
  const movedNodes = new Set<Node>();
  const serverBody: string[] = [];
  const serverRefs = new Set<string>();

  for (const item of items) {
    const fnName = exportedFunctionName(item.node);
    if (fnName && MOVED_FUNCTIONS.has(fnName)) {
      movedNodes.add(item.node);
      serverBody.push(code.slice(item.node.start, item.node.end));
      for (const ref of item.refs) serverRefs.add(ref);
      report.auto(file, `${fnName} → page.server (fora do bundle do navegador)`);
      continue;
    }
    const constant = exportedConst(item.node);
    if (constant && SEGMENT.has(constant.name)) {
      movedNodes.add(item.node);
      const text = segmentConfig(constant.name, constant.init, file, report, options.rsc);
      if (text) serverBody.push(text);
    }
  }

  // Página async → loader.
  let loader: string | null = null;
  let pageDataType = false;
  let loaderPageProps = false;
  const loaderRefs = new Set<string>();
  const found = defaultFunction(program);
  if (found && found.fn.async && !options.rsc) {
    const converted = asyncPageToLoader(code, file, found.fn, options, report);
    if (converted) {
      edits.push(...converted.edits);
      loader = converted.loader || null;
      pageDataType = converted.usesData && !options.js;
      loaderPageProps = Boolean(converted.pageProps);
      for (const ref of converted.refs) loaderRefs.add(ref);
    }
  }

  if (serverBody.length === 0 && loader === null) {
    // Só config sem equivalente (`runtime`, `revalidate = 0`...): sai do page.tsx e não há page.server.
    for (const node of movedNodes) edits.push(removeStatement(code, node.start, node.end));
    return { page: edits.length ? applyEdits(code, edits) : code, server: null };
  }

  // O que o código movido precisa (imports e funções do módulo).
  const allRefs = new Set([...serverRefs, ...loaderRefs]);
  const needed = closure(items, allRefs, movedNodes);
  const lines = closureText(code, items, needed);
  const declarations = needed.declarations.map((item) => code.slice(item.node.start, item.node.end));

  // O que sai do page.tsx: os movidos e o que só eles usavam.
  const candidates = new Set<string>();
  for (const names of needed.imports.values()) for (const name of names) candidates.add(name);
  for (const item of needed.declarations) for (const name of item.names) candidates.add(name);
  // A função da página continua no arquivo, mas sem o trecho que virou loader.
  const pageFn = found ? items.find((item) => item.node === found.statement) : undefined;
  const pageRefsAfter = loader && pageFn ? remainingRefs(code, file, edits, pageFn) : null;
  const scopedItems = pageRefsAfter && pageFn ? items.map((item) => (item === pageFn ? { ...item, refs: pageRefsAfter } : item)) : items;
  const unused = unusedAfterMove(scopedItems, movedNodes, new Set(), candidates);

  for (const item of items) {
    if (movedNodes.has(item.node) || unused.declarations.has(item.node)) {
      edits.push(removeStatement(code, item.node.start, item.node.end));
    } else if (item.import && unused.importNames.size > 0) {
      const text = importWithout(code, item.node, unused.importNames);
      if (text === "") edits.push({ start: item.node.start, end: endWithNewline(code, item.node.end), text });
      else if (text !== code.slice(item.node.start, item.node.end)) edits.push({ start: item.node.start, end: item.node.end, text });
    }
  }
  if (pageDataType) {
    // No começo do arquivo: não esbarra nas edições dos imports.
    edits.push({ start: 0, end: 0, text: 'import type { Data } from "./page.server";\n' });
  }

  const server = [
    "// Só no servidor: o navegador nunca importa este arquivo (gerado por `oxact migrate`).",
    ...(loader && !options.js ? ['import type { LoaderArgs } from "@oxact/client";'] : []),
    ...(loader && loaderPageProps ? ['import { nextPageProps } from "@oxact/next/page";'] : []),
    ...lines,
    "",
    ...declarations.flatMap((text) => [text, ""]),
    ...serverBody.flatMap((text) => [text, ""]),
    ...(loader ? [loader, ""] : []),
  ].join("\n");
  return { page: applyEdits(code, edits), server: `${server.replace(/\n{3,}/g, "\n\n").trimEnd()}\n` };
}

function endWithNewline(code: string, end: number): number {
  return code[end] === "\n" ? end + 1 : end;
}

/** Referências da função da página depois das edições do loader. */
function remainingRefs(code: string, file: string, edits: Edit[], pageFn: TopLevel): Set<string> {
  const inside = edits.filter((edit) => edit.start >= pageFn.node.start && edit.end <= pageFn.node.end);
  const text = applyEdits(code.slice(pageFn.node.start, pageFn.node.end), inside.map((edit) => ({ ...edit, start: edit.start - pageFn.node.start, end: edit.end - pageFn.node.start })));
  try {
    const refs = references(parse(text, file).body);
    for (const name of pageFn.names) refs.delete(name);
    return refs;
  } catch {
    return pageFn.refs;
  }
}

interface LoaderConversion {
  edits: Edit[];
  loader: string;
  refs: Set<string>;
  usesData: boolean;
  /** O loader usa `nextPageProps`. */
  pageProps?: boolean;
}

function asyncPageToLoader(code: string, file: string, fn: Node, options: SplitOptions, report: Report): LoaderConversion | null {
  const body = fn.body as Node;
  const asyncEdit = asyncKeyword(code, fn);
  if (body.type !== "BlockStatement") {
    // `async () => <div/>`: nada a carregar.
    report.auto(file, "página async sem await → função comum");
    return asyncEdit ? { edits: [asyncEdit], loader: "", refs: new Set(), usesData: false } : null;
  }
  const statements = body.body as Node[];
  const last = statements[statements.length - 1];
  const before = statements.slice(0, -1);
  let awaits = false;
  walk(before, (node) => {
    if (node.type === "AwaitExpression" || node.type === "ForOfStatement") awaits ||= node.type === "AwaitExpression" || Boolean(node.await);
  });
  if (!awaits && !hasAwaitIn(last)) {
    report.auto(file, "página async sem await → função comum");
    return asyncEdit ? { edits: [asyncEdit], loader: "", refs: new Set(), usesData: false } : null;
  }
  const manual = (why: string) => {
    report.manual(file, `página async não convertida (${why}): leve a busca de dados para o loader do page.server.ts, ou use rsc: true`);
    return null;
  };
  if (!last || last.type !== "ReturnStatement") return manual("não termina num return");
  if (before.some((statement) => hasReturn(statement))) return manual("tem mais de um return");
  if (hasJsx(before)) return manual("monta JSX antes do return");
  if (hasAwaitIn(last)) return manual("tem await dentro do JSX");

  const declared = new Set<string>();
  for (const statement of before) {
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations as Node[]) for (const name of bindingNames(declarator.id as Node)) declared.add(name);
    } else if (statement.type === "FunctionDeclaration") {
      return manual("declara funções no corpo");
    }
  }
  const params = fn.params as Node[];
  const paramNames = new Set(params.flatMap((param) => bindingNames(param)));
  const returnRefs = references(last);
  const data = [...returnRefs].filter((name) => declared.has(name) || paramNames.has(name));

  // Loader: o mesmo código, com `params` e `searchParams` como o Next 15
  // entrega (promises), que também funcionam como objetos (Next 14).
  const js = options.js;
  // `data` é a prop da página: se o código já usa o nome, a prop ganha outro.
  const prop = declared.has("data") || paramNames.has("data") ? "loaderData" : "data";
  const propsParam = js ? (prop === "data" ? "{ data }" : `{ data: ${prop} }`) : `${prop === "data" ? "{ data }" : `{ data: ${prop} }`}: { data: Data }`;
  const propsBinding = params[0] ? withoutType(code, params[0]) : null;
  const loaderLines = [
    `export async function loader(${js ? "args" : "args: LoaderArgs"}) {`,
    // params e searchParams como no Next 15+ (promises que também são os objetos).
    ...(propsBinding ? [`  const ${propsBinding} = nextPageProps(args);`] : []),
    ...before.map((statement) => `  ${code.slice(statement.start, statement.end).split("\n").join("\n  ").replace(/\n {2}(\s*)$/, "\n$1")}`),
    `  return { ${data.join(", ")} };`,
    "}",
  ];
  if (!js) loaderLines.push("", "export type Data = Awaited<ReturnType<typeof loader>>;");

  const edits: Edit[] = [];
  if (asyncEdit) edits.push(asyncEdit);
  // Parâmetros: só `data`.
  if (params.length > 0) {
    edits.push({
      start: params[0].start,
      end: params[params.length - 1].end,
      text: data.length > 0 ? propsParam : "",
    });
  } else if (data.length > 0) {
    const open = code.indexOf("(", fn.start);
    edits.push({ start: open + 1, end: open + 1, text: propsParam });
  }
  // Corpo: o que virou loader sai; os dados vêm de `data`.
  if (before.length > 0) {
    edits.push({ start: before[0].start, end: last.start, text: data.length > 0 ? `const { ${data.join(", ")} } = ${prop};\n  ` : "" });
  }
  const refs = references(before);
  if (propsBinding && params[0]) for (const ref of references(params[0])) refs.add(ref);
  for (const name of declared) refs.delete(name);
  for (const name of paramNames) refs.delete(name);
  report.auto(file, `página async → loader no page.server${data.length ? ` (dados: ${data.join(", ")})` : ""}`);
  if (data.length > 0) report.change(file, "os dados do loader passam por JSON até a página: Date vira string; Map, Set e classes não passam");
  return { edits, loader: loaderLines.join("\n"), refs, usesData: data.length > 0, pageProps: Boolean(propsBinding) };
}

function hasAwaitIn(node: Node | undefined): boolean {
  let found = false;
  if (node) {
    walk(node, (current) => {
      if (current.type === "AwaitExpression") found = true;
    });
  }
  return found;
}

/** Edição que tira o `async` de uma função. */
function asyncKeyword(code: string, fn: Node): Edit | null {
  const index = code.indexOf("async", fn.start);
  if (index < 0 || index > ((fn.body as Node).start ?? fn.end)) return null;
  let end = index + 5;
  while (code[end] === " ") end++;
  return { start: index, end, text: "" };
}

/** Componentes `async` fora de páginas: no SSR, não funcionam. */
export function asyncComponents(code: string, file: string): string[] {
  let program: Program;
  try {
    program = parse(code, file);
  } catch {
    return [];
  }
  if (isDirective(program, "use client")) return [];
  const out: string[] = [];
  for (const node of program.body) {
    const declaration = node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration" ? ((node.declaration as Node | null) ?? node) : node;
    const check = (name: string | undefined, fn: Node | undefined) => {
      if (name && fn && fn.async && /^[A-Z]/.test(name) && hasJsx(fn)) out.push(name);
    };
    if (declaration.type === "FunctionDeclaration") check((declaration.id as Node | null)?.name as string | undefined ?? "default", declaration);
    else if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations as Node[]) {
        if ((declarator.id as Node).type === "Identifier") check((declarator.id as Node).name as string, declarator.init as Node | undefined);
      }
    } else if (/Function/.test(declaration.type) && node.type === "ExportDefaultDeclaration") {
      if (declaration.async && hasJsx(declaration)) out.push("default");
    }
  }
  return out;
}
