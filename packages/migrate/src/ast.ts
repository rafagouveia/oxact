// AST: o parser é o oxc que vem no Rolldown (o mesmo do Vite 8), então o
// codemod lê TS, TSX e JSX como o build lê.

import { parseAst } from "rolldown/parseAst";
import { type Node, walkAst } from "@oxact/next/transform";

export type { Node };
export interface Program extends Node {
  body: Node[];
}

export function lang(file: string): "ts" | "tsx" | "jsx" | "js" {
  if (/\.[cm]?ts$/.test(file)) return "ts";
  if (file.endsWith(".tsx")) return "tsx";
  return "jsx";
}

export function parse(code: string, file: string): Program {
  return parseAst(code, { lang: lang(file), sourceType: "module" }, file) as unknown as Program;
}

export const walk = walkAst;

/** Nomes ligados por um padrão (`{ a, b: [c] }` → a, c). */
export function bindingNames(pattern: Node | null | undefined, out: string[] = []): string[] {
  if (!pattern) return out;
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern.name as string);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties as Node[]) {
        bindingNames(property.type === "RestElement" ? (property.argument as Node) : (property.value as Node), out);
      }
      break;
    case "ArrayPattern":
      for (const element of pattern.elements as (Node | null)[]) bindingNames(element, out);
      break;
    case "RestElement":
      bindingNames(pattern.argument as Node, out);
      break;
    case "AssignmentPattern":
      bindingNames(pattern.left as Node, out);
      break;
    case "TSParameterProperty":
      bindingNames(pattern.parameter as Node, out);
      break;
  }
  return out;
}

/**
 * Identificadores usados num trecho (aproximação por excesso: inclui nomes
 * de escopos internos). Ignora chaves de objeto e propriedades de membro.
 */
export function references(node: Node | Node[]): Set<string> {
  const out = new Set<string>();
  const skip = new WeakSet<object>();
  walk(node, (current, parent) => {
    if (skip.has(current)) return;
    if (current.type === "MemberExpression" && !current.computed) skip.add(current.property as Node);
    if ((current.type === "Property" || current.type === "MethodDefinition" || current.type === "PropertyDefinition") && !current.computed && !current.shorthand) {
      skip.add(current.key as Node);
    }
    if (current.type === "JSXAttribute") skip.add(current.name as Node);
    if (current.type === "JSXMemberExpression") skip.add(current.property as Node);
    if (current.type === "TSQualifiedName") skip.add(current.right as Node);
    if (current.type === "TSPropertySignature" && !current.computed) skip.add(current.key as Node);
    if ((current.type === "Identifier" || current.type === "JSXIdentifier") && !skip.has(current)) {
      // `<div>` não é uma referência; `<Foo>` é.
      if (current.type === "JSXIdentifier" && /^[a-z]/.test(current.name as string) && parent?.type !== "JSXMemberExpression") return;
      out.add(current.name as string);
    }
  });
  return out;
}

/** O que uma instrução de nível de módulo declara. */
export function declaredNames(statement: Node): string[] {
  const node = statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
    ? ((statement.declaration as Node | null) ?? statement)
    : statement;
  switch (node.type) {
    case "ImportDeclaration":
      return ((node.specifiers as Node[] | null) ?? []).map((specifier) => (specifier.local as Node).name as string);
    case "FunctionDeclaration":
    case "ClassDeclaration":
    case "TSEnumDeclaration":
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
      return node.id ? [(node.id as Node).name as string] : [];
    case "VariableDeclaration":
      return (node.declarations as Node[]).flatMap((declarator) => bindingNames(declarator.id as Node));
    default:
      return [];
  }
}

/** Nome exportado por uma instrução `export ...` (`default` no export padrão). */
export function exportedNames(statement: Node): string[] {
  if (statement.type === "ExportDefaultDeclaration") return ["default"];
  if (statement.type !== "ExportNamedDeclaration") return [];
  if (statement.declaration) return declaredNames(statement.declaration as Node);
  return ((statement.specifiers as Node[]) ?? []).map((specifier) => {
    const exported = specifier.exported as Node;
    return exported.type === "Identifier" ? (exported.name as string) : String(exported.value);
  });
}

/** Valor literal simples (número, string, booleano, null, array e objeto de literais). */
export function literalValue(node: Node | undefined): { ok: true; value: unknown } | { ok: false } {
  if (!node) return { ok: false };
  switch (node.type) {
    case "Literal":
      return { ok: true, value: node.value };
    case "UnaryExpression":
      if (node.operator === "-" && (node.argument as Node).type === "Literal") return { ok: true, value: -((node.argument as Node).value as number) };
      return { ok: false };
    case "TemplateLiteral":
      if ((node.expressions as Node[]).length === 0) return { ok: true, value: ((node.quasis as Node[])[0].value as { cooked: string }).cooked };
      return { ok: false };
    case "ArrayExpression": {
      const out: unknown[] = [];
      for (const element of node.elements as Node[]) {
        const value = literalValue(element);
        if (!value.ok) return value;
        out.push(value.value);
      }
      return { ok: true, value: out };
    }
    case "ObjectExpression": {
      const out: Record<string, unknown> = {};
      for (const property of node.properties as Node[]) {
        if (property.type !== "Property" || property.computed) return { ok: false };
        const key = property.key as Node;
        const value = literalValue(property.value as Node);
        if (!value.ok) return value;
        out[key.type === "Identifier" ? (key.name as string) : String(key.value)] = value.value;
      }
      return { ok: true, value: out };
    }
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return literalValue(node.expression as Node);
    default:
      return { ok: false };
  }
}

/** Remove a anotação de tipo de um parâmetro (`{ params }: Props` → `{ params }`). */
export function withoutType(code: string, param: Node): string {
  const annotation = param.typeAnnotation as Node | null | undefined;
  return code.slice(param.start, annotation ? annotation.start : param.end).trimEnd();
}
