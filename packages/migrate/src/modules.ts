// Mover código entre módulos: o que uma instrução usa de imports e de
// declarações do nível do módulo, e o que sobra sem uso depois de mover.

import { declaredNames, type Node, type Program, references } from "./ast.ts";

export interface TopLevel {
  node: Node;
  names: string[];
  refs: Set<string>;
  import: boolean;
  exported: boolean;
}

export function topLevel(program: Program): TopLevel[] {
  return program.body.map((node) => {
    const names = declaredNames(node);
    const refs = node.type === "ImportDeclaration" ? new Set<string>() : references(node);
    for (const name of names) refs.delete(name);
    return {
      node,
      names,
      refs,
      import: node.type === "ImportDeclaration",
      exported: node.type.startsWith("Export"),
    };
  });
}

/** Um import com só alguns nomes (`import { a, b as c } from "x"`). */
export function importSubset(code: string, node: Node, locals: Set<string>): string | null {
  const specifiers = ((node.specifiers as Node[] | null) ?? []).filter((specifier) => locals.has((specifier.local as Node).name as string));
  if (specifiers.length === 0) return null;
  const typeDecl = node.importKind === "type";
  const source = code.slice((node.source as Node).start, (node.source as Node).end);
  const defaults = specifiers.filter((s) => s.type === "ImportDefaultSpecifier").map((s) => (s.local as Node).name as string);
  const namespace = specifiers.find((s) => s.type === "ImportNamespaceSpecifier");
  const named = specifiers.filter((s) => s.type === "ImportSpecifier").map((s) => code.slice(s.start, s.end));
  const parts: string[] = [...defaults];
  if (namespace) parts.push(`* as ${(namespace.local as Node).name as string}`);
  if (named.length) parts.push(`{ ${named.join(", ")} }`);
  return `import ${typeDecl ? "type " : ""}${parts.join(", ")} from ${source};`;
}

export interface Closure {
  /** Imports necessários: declaração → nomes locais. */
  imports: Map<Node, Set<string>>;
  /** Declarações do módulo copiadas (na ordem do arquivo). */
  declarations: TopLevel[];
}

/**
 * O que um trecho de código precisa do módulo: imports e declarações (e, por
 * sua vez, o que elas precisam).
 */
export function closure(items: TopLevel[], refs: Set<string>, exclude: Set<Node>): Closure {
  const byName = new Map<string, TopLevel>();
  for (const item of items) for (const name of item.names) byName.set(name, item);
  const imports = new Map<Node, Set<string>>();
  const included = new Set<TopLevel>();
  const queue = [...refs];
  while (queue.length > 0) {
    const name = queue.pop() as string;
    const item = byName.get(name);
    if (!item || exclude.has(item.node)) continue;
    if (item.import) {
      let set = imports.get(item.node);
      if (!set) {
        set = new Set();
        imports.set(item.node, set);
      }
      set.add(name);
      continue;
    }
    if (included.has(item)) continue;
    included.add(item);
    queue.push(...item.refs);
  }
  return { imports, declarations: items.filter((item) => included.has(item)) };
}

/**
 * Depois de tirar `moved` do módulo: declarações e nomes importados que só o
 * código movido usava (e que podem sair do arquivo original).
 */
export function unusedAfterMove(
  items: TopLevel[],
  moved: Set<Node>,
  extraRefs: Set<string>,
  candidates: Set<string>,
): { declarations: Set<Node>; importNames: Set<string> } {
  const removed = new Set<Node>(moved);
  // Ponto fixo: tirar uma declaração pode deixar outra sem uso.
  for (;;) {
    const used = new Set(extraRefs);
    for (const item of items) if (!removed.has(item.node)) for (const ref of item.refs) used.add(ref);
    let changed = false;
    for (const item of items) {
      if (removed.has(item.node) || item.import || item.exported) continue;
      if (item.names.length > 0 && item.names.every((name) => candidates.has(name) && !used.has(name))) {
        removed.add(item.node);
        changed = true;
      }
    }
    if (!changed) {
      const importNames = new Set<string>();
      for (const name of candidates) if (!used.has(name)) importNames.add(name);
      for (const node of moved) removed.delete(node);
      return { declarations: removed, importNames };
    }
  }
}

/** Texto de um import sem os nomes em `drop` (`""` se não sobrar nenhum). */
export function importWithout(code: string, node: Node, drop: Set<string>): string {
  const specifiers = (node.specifiers as Node[] | null) ?? [];
  if (specifiers.length === 0) return code.slice(node.start, node.end);
  const keep = new Set(specifiers.map((s) => (s.local as Node).name as string).filter((name) => !drop.has(name)));
  if (keep.size === specifiers.length) return code.slice(node.start, node.end);
  return importSubset(code, node, keep) ?? "";
}

/** Onde inserir imports novos: depois do último import (ou das diretivas). */
export function importInsertionPoint(program: Program): number {
  let point = 0;
  for (const node of program.body) {
    if (node.type === "ImportDeclaration") point = node.end;
    else if (node.type === "ExpressionStatement" && typeof node.directive === "string" && point === 0) point = node.end;
    else if (point > 0) break;
  }
  return point;
}
