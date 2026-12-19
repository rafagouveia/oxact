// `params` e `searchParams` no formato do Next 15+ (promises), com
// `nextPageProps` de `@oxact/next/page`:
//
//   export default async function Page({ searchParams }: Props) {      export default async function Page(__nextProps: Props) {
//     const { q } = await searchParams;                         →         const { searchParams } = nextPageProps(__nextProps);
//                                                                         const { q } = await searchParams;
//
// Vale para a página e o layout (o export padrão) e para `generateMetadata`
// e `generateViewport`.

import { applyEdits, type Edit } from "@oxact/next/transform";
import { type Node, parse, type Program, walk, withoutType } from "./ast.ts";
import { importInsertionPoint } from "./modules.ts";

export const PAGE_PROPS_MODULE = "@oxact/next/page";
const KEYS = new Set(["params", "searchParams"]);

/** A função do `export default` ou de um export nomeado. */
function findFunction(program: Program, name: string): Node | null {
  const named = (node: Node) => {
    const declaration = node.declaration as Node | null;
    if (!declaration) return null;
    if (declaration.type === "FunctionDeclaration" && (declaration.id as Node | null)?.name === name) return declaration;
    if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations as Node[]) {
        if ((declarator.id as Node).name === name && /Function/.test((declarator.init as Node | undefined)?.type ?? "")) return declarator.init as Node;
      }
    }
    return null;
  };
  for (const node of program.body) {
    if (name === "default" && node.type === "ExportDefaultDeclaration") {
      const declaration = node.declaration as Node;
      if (/Function/.test(declaration.type)) return declaration;
      if (declaration.type === "Identifier") {
        // `export default Page;`: a declaração com esse nome.
        for (const other of program.body) {
          const target = other.type === "ExportNamedDeclaration" ? (other.declaration as Node | null) : other;
          if (target?.type === "FunctionDeclaration" && (target.id as Node | null)?.name === declaration.name) return target;
          if (target?.type === "VariableDeclaration") {
            for (const declarator of target.declarations as Node[]) {
              if ((declarator.id as Node).name === declaration.name && /Function/.test((declarator.init as Node | undefined)?.type ?? "")) return declarator.init as Node;
            }
          }
        }
      }
    }
    if (name !== "default" && node.type === "ExportNamedDeclaration") {
      const found = named(node);
      if (found) return found;
    }
  }
  return null;
}

/** O parâmetro usa `params`/`searchParams` (desestruturados ou como `props.params`)? */
function usesPageProps(fn: Node): boolean {
  const param = (fn.params as Node[])[0];
  if (!param) return false;
  const pattern = param.type === "AssignmentPattern" ? (param.left as Node) : param;
  if (pattern.type === "ObjectPattern") {
    return (pattern.properties as Node[]).some((property) => property.type === "Property" && KEYS.has(((property.key as Node).name ?? (property.key as Node).value) as string));
  }
  if (pattern.type !== "Identifier") return false;
  let found = false;
  walk(fn.body as Node, (node) => {
    if (node.type === "MemberExpression" && (node.object as Node).type === "Identifier" && (node.object as Node).name === pattern.name && KEYS.has((node.property as Node).name as string)) found = true;
  });
  return found;
}

/** Aplica `nextPageProps` nas funções `names` que usam `params`/`searchParams`. */
export function wrapPageProps(code: string, file: string, names: string[]): { code: string; wrapped: string[] } {
  if (!/params|searchParams/.test(code)) return { code, wrapped: [] };
  let program: Program;
  try {
    program = parse(code, file);
  } catch {
    return { code, wrapped: [] };
  }
  const edits: Edit[] = [];
  const wrapped: string[] = [];
  const typed = /\.tsx?$/.test(file);
  for (const name of names) {
    const fn = findFunction(program, name);
    if (!fn || !usesPageProps(fn)) continue;
    const param = (fn.params as Node[])[0];
    const pattern = withoutType(code, param);
    const annotation = param.typeAnnotation as Node | undefined;
    const annotationText = annotation ? code.slice(annotation.start, annotation.end) : "";
    edits.push({ start: param.start, end: param.end, text: `__nextProps${typed ? annotationText : ""}` });
    const line = `const ${pattern} = nextPageProps(__nextProps);`;
    const body = fn.body as Node;
    if (body.type === "BlockStatement") {
      edits.push({ start: body.start + 1, end: body.start + 1, text: `\n  ${line}` });
    } else {
      // Arrow com expressão (talvez entre parênteses): tudo depois do `=>`.
      const arrow = code.lastIndexOf("=>", body.start) + 2;
      const expression = code.slice(arrow, fn.end).trim();
      edits.push({ start: arrow, end: fn.end, text: ` {\n  ${line}\n  return ${expression};\n}` });
    }
    wrapped.push(name);
  }
  if (edits.length === 0) return { code, wrapped };
  if (!/\bnextPageProps\b/.test(code.slice(0, importInsertionPoint(program)))) {
    const point = importInsertionPoint(program);
    const importLine = `import { nextPageProps } from "${PAGE_PROPS_MODULE}";`;
    edits.push({ start: point, end: point, text: point > 0 ? `\n${importLine}` : `${importLine}\n` });
  }
  return { code: applyEdits(code, edits), wrapped };
}
