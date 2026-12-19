// `"use cache"` (Fase 15): açúcar sobre `cache.wrap` (função async) e sobre
// o cache de fragmento (componente). O corpo da função vira uma função
// interna, e a original passa a chamar o runtime com um id estável:
//
//   export async function produtos(cat) { "use cache"; ... }
//   →
//   export async function produtos(...a) { return __rr_cacheFunction(ID, this, a, __rr_cached_produtos); }
//   async function __rr_cached_produtos(cat) { ... }
//
// O id é `arquivo#nome@hash do módulo`: um deploy com o código novo não lê o
// resultado do código velho. Só funções do nível do módulo: uma closure
// capturaria valores que a chave não vê, então é erro de build.

import { createHash } from "node:crypto";
import { parseAst } from "vite";

const DIRECTIVE = "use cache";
const QUICK = /(["'])use cache\1/;

/** APIs da requisição que não podem ser lidas dentro de `"use cache"`. */
const REQUEST_APIS = new Set(["headers", "cookies", "connection", "useSession", "draftMode"]);

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export function hasUseCache(code: string): boolean {
  return QUICK.test(code);
}

function isDirective(statement: Node | undefined): boolean {
  if (!statement || statement.type !== "ExpressionStatement") return false;
  if (statement.directive === DIRECTIVE) return true;
  const expression = statement.expression as Node;
  return expression?.type === "Literal" && expression.value === DIRECTIVE && typeof statement.directive === "string";
}

function bodyOf(fn: Node): Node[] | null {
  const body = fn.body as Node | null;
  return body && body.type === "BlockStatement" ? (body.body as Node[]) : null;
}

/** Os primeiros comandos da função são diretivas; alguma é "use cache"? */
function useCacheDirective(fn: Node): Node | null {
  const body = bodyOf(fn);
  if (!body) return null;
  for (const statement of body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    if (isDirective(statement)) return statement;
  }
  return null;
}

const isFunction = (node: Node | null | undefined): boolean =>
  !!node && (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression");

interface Target {
  /** O nó da função. */
  fn: Node;
  /** Nome do export/variável (para o id e para a função interna). */
  name: string;
  /** Onde a função interna entra (fim do comando do nível do módulo). */
  after: number;
  directive: Node;
}

function walk(node: unknown, visit: (node: Node) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  const n = node as Node;
  if (typeof n.type === "string") visit(n);
  for (const key of Object.keys(n)) {
    if (key === "type" || key === "start" || key === "end") continue;
    const value = n[key];
    if (value && typeof value === "object") walk(value, visit);
  }
}

export interface UseCacheOptions {
  /** Modo RSC (ADR-0014): componente "use cache" não é suportado lá. */
  rsc?: boolean;
}

/** Transforma o módulo; `null` se ele não tem `"use cache"` em função. */
export function transformUseCache(code: string, file: string, options: UseCacheOptions = {}): string | null {
  if (!hasUseCache(code)) return null;
  const program = parseAst(code) as unknown as Node & { body: Node[] };
  const fail = (message: string): never => {
    throw new Error(`${file}: ${message}`);
  };
  // "use cache" no topo do arquivo: deixaria implícito o que entra na chave.
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    if (isDirective(statement)) fail('"use cache" no topo do arquivo não é suportado; ponha a diretiva em cada função');
  }

  // Nomes importados das APIs da requisição (para o erro de build).
  const requestNames = new Map<string, string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = String((statement.source as Node).value);
    if (!source.startsWith("@oxact/") && !source.startsWith("next/")) continue;
    for (const specifier of statement.specifiers as Node[]) {
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = (specifier.imported as Node).name ?? (specifier.imported as Node).value;
      if (REQUEST_APIS.has(String(imported))) requestNames.set(String((specifier.local as Node).name), String(imported));
    }
  }

  const targets: Target[] = [];
  const allowed = new Set<Node>();
  for (const statement of program.body) {
    let declaration = statement;
    if (statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration") {
      declaration = statement.declaration as Node;
      if (!declaration) continue;
    }
    if (isFunction(declaration)) {
      const directive = useCacheDirective(declaration);
      if (!directive) continue;
      const id = declaration.id as Node | null;
      targets.push({ fn: declaration, name: id ? String(id.name) : "default", after: statement.end, directive });
      allowed.add(declaration);
      continue;
    }
    if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations as Node[]) {
        const init = declarator.init as Node;
        if (!isFunction(init)) continue;
        const directive = useCacheDirective(init);
        if (!directive) continue;
        const id = declarator.id as Node;
        if (id.type !== "Identifier") fail('"use cache" com desestruturação não é suportado');
        targets.push({ fn: init, name: String(id.name), after: statement.end, directive });
        allowed.add(init);
      }
    }
  }
  // Qualquer outra função com a diretiva está dentro de outra: closure.
  walk(program.body, (node) => {
    if (isFunction(node) && !allowed.has(node) && useCacheDirective(node)) {
      fail(
        '"use cache" só em funções do nível do módulo: numa função interna, as variáveis capturadas não entrariam na chave do cache',
      );
    }
  });
  if (targets.length === 0) return null;

  const hash = createHash("sha256").update(code).digest("hex").slice(0, 10);
  const edits: { start: number; end: number; text: string }[] = [];
  let usesFunction = false;
  let usesComponent = false;
  for (const target of targets) {
    const { fn, name } = target;
    const what = `"use cache" (${name})`;
    if (fn.generator) fail(`${what}: geradores não são suportados`);
    const component = /^[A-Z]/.test(name) && !fn.async;
    if (!component && !fn.async) {
      fail(`${what}: a diretiva vale para funções async (dado em JSON) ou componentes (nome com maiúscula)`);
    }
    if (component && options.rsc) {
      fail(`${what}: componente "use cache" não funciona no modo RSC (guardaria Flight, ADR-0014); use <Cached> ou uma função async`);
    }
    const body = fn.body as Node;
    // Erro de build: ler a requisição dentro do cálculo compartilhado.
    walk(body, (node) => {
      if (node.type !== "CallExpression") return;
      const callee = node.callee as Node;
      if (callee.type === "Identifier" && requestNames.has(String(callee.name))) {
        fail(`${what}: ${requestNames.get(String(callee.name))}() não pode ser lido aqui (o resultado é compartilhado entre usuários); passe o valor como argumento`);
      }
    });
    const params = fn.params as Node[];
    const paramsText = params.length > 0 ? code.slice(params[0].start, params[params.length - 1].end) : "";
    const inner = `__rr_cached_${name.replace(/[^\w$]/g, "_")}`;
    const id = JSON.stringify(`${file}#${name}@${hash}`);
    const bodyText =
      code.slice(body.start + 1, target.directive.start) +
      " ".repeat(target.directive.end - target.directive.start) +
      code.slice(target.directive.end, body.end - 1);
    const self = fn.type === "ArrowFunctionExpression" ? "undefined" : "this";
    const declarationName = fn.type === "FunctionDeclaration" && fn.id ? ` ${String((fn.id as Node).name)}` : "";
    let replacement: string;
    let innerText: string;
    if (component) {
      usesComponent = true;
      replacement = `function${declarationName}(...__rr_args) { return __rr_cacheComponent(${id}, __rr_args, ${inner}); }`;
      innerText = `\nfunction ${inner}(${paramsText}) {${bodyText}}\n`;
    } else {
      usesFunction = true;
      replacement = `async function${declarationName}(...__rr_args) { return __rr_cacheFunction(${id}, ${self}, __rr_args, ${inner}); }`;
      innerText = `\nasync function ${inner}(${paramsText}) {${bodyText}}\n`;
    }
    edits.push({ start: fn.start, end: fn.end, text: replacement });
    edits.push({ start: target.after, end: target.after, text: innerText });
  }

  // Imports depois do prólogo de diretivas ("use client", "use server").
  let prologue = 0;
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    prologue = statement.end;
  }
  const imports = [
    usesFunction ? `import { cacheFunction as __rr_cacheFunction } from "@oxact/server/use-cache";` : "",
    usesComponent ? `import { cacheComponent as __rr_cacheComponent } from "@oxact/router";` : "",
  ]
    .filter(Boolean)
    .join("\n");
  edits.push({ start: prologue, end: prologue, text: `\n${imports}\n` });

  // Aplica de trás para frente (as posições continuam valendo).
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = code;
  for (const edit of edits) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}
