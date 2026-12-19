// `"use cache"` é nativo no oxact (o plugin do Vite transforma a função):
// o codemod mantém a diretiva, e `cacheLife`/`cacheTag` de `next/cache`
// passam para `@oxact/server/cache` pela troca de imports. Aqui só se
// aponta o que seria erro de build no nativo:
//
// - `"use cache"` no topo do arquivo;
// - numa função que não está no nível do módulo (a closure não entraria na chave);
// - numa função que não é `async` nem componente;
// - `"use cache: private"`/`"use cache: remote"` (não existem);
// - `headers()`, `cookies()`, `connection()` ou `draftMode()` lá dentro.

import { type Node, parse, type Program, walk } from "./ast.ts";
import type { Report } from "./report.ts";

const REQUEST_APIS = new Set(["headers", "cookies", "connection", "draftMode", "useSession"]);

function directiveOf(fn: Node): string | null {
  const body = fn.body as Node | undefined;
  if (body?.type !== "BlockStatement") return null;
  const first = (body.body as Node[])[0];
  if (first?.type !== "ExpressionStatement" || typeof first.directive !== "string") return null;
  return (first.directive as string).startsWith("use cache") ? (first.directive as string) : null;
}

/** Funções do nível do módulo (com o nome usado no relatório). */
function topLevelFunctions(program: Program): Map<Node, string> {
  const out = new Map<Node, string>();
  for (const node of program.body) {
    const declaration = node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration" ? ((node.declaration as Node | null) ?? node) : node;
    if (declaration.type === "FunctionDeclaration") out.set(declaration, ((declaration.id as Node | null)?.name as string) ?? "default");
    else if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations as Node[]) {
        const init = declarator.init as Node | undefined;
        if (init && /Function/.test(init.type)) out.set(init, ((declarator.id as Node).name as string) ?? "?");
      }
    } else if (/Function/.test(declaration.type)) out.set(declaration, "default");
  }
  return out;
}

export function checkUseCache(code: string, file: string, report: Report): void {
  if (!code.includes("use cache")) return;
  let program: Program;
  try {
    program = parse(code, file);
  } catch {
    return;
  }
  for (const node of program.body) {
    if (node.type !== "ExpressionStatement" || typeof node.directive !== "string") break;
    if ((node.directive as string).startsWith("use cache")) {
      report.manual(file, '"use cache" no topo do arquivo é erro de build no oxact: ponha a diretiva em cada função (ou use o cache do page.server.ts)');
    }
  }
  // As APIs da requisição importadas (de next/headers ou do oxact).
  const requestNames = new Set<string>();
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration") continue;
    const source = String((node.source as Node).value);
    if (!source.startsWith("next/") && !source.startsWith("@oxact/")) continue;
    for (const specifier of (node.specifiers as Node[]) ?? []) {
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = String((specifier.imported as Node).name ?? (specifier.imported as Node).value);
      if (REQUEST_APIS.has(imported)) requestNames.add((specifier.local as Node).name as string);
    }
  }
  const topLevel = topLevelFunctions(program);
  walk(program, (node) => {
    if (!/Function/.test(node.type)) return;
    const directive = directiveOf(node);
    if (!directive) return;
    const name = topLevel.get(node) ?? ((node.id as Node | null)?.name as string | undefined) ?? "função anônima";
    if (!topLevel.has(node)) {
      report.manual(file, `"use cache" em ${name}, que não está no nível do módulo: erro de build (as variáveis capturadas não entrariam na chave); mova a função para o topo`);
      return;
    }
    if (directive !== "use cache") {
      report.manual(file, `"${directive}" em ${name} não existe no oxact: use "use cache" (só para dado compartilhado entre usuários) ou tire o cache`);
      return;
    }
    const component = /^[A-Z]/.test(name);
    if (!node.async && !component) {
      report.manual(file, `"use cache" em ${name}: precisa ser uma função async (ou um componente)`);
      return;
    }
    let reads: string | null = null;
    walk(node.body as Node, (inner) => {
      if (inner.type === "CallExpression" && (inner.callee as Node).type === "Identifier" && requestNames.has((inner.callee as Node).name as string)) {
        reads = (inner.callee as Node).name as string;
      }
    });
    if (reads) {
      report.manual(file, `"use cache" em ${name} lê ${reads}(): erro de build no oxact (o resultado é compartilhado); passe o valor como argumento`);
      return;
    }
    report.auto(file, `"use cache" em ${name}: nativo (fica como está; ${component ? "o HTML vai para o cache de fragmento" : "o resultado vai para o cache.wrap"})`);
  });
}
