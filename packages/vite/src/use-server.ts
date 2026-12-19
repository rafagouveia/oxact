// Transformação dos módulos "use server" (ADR-0003).
//
// Servidor: mantém o código e registra cada export com um id estável.
// Cliente: troca o módulo inteiro por stubs que chamam o servidor; o código
// da action (e seus imports, como banco e segredos) nunca chega ao navegador.

import { createHash } from "node:crypto";
import { parseAst } from "vite";

const USE_SERVER = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*["']use server["'];?/;

export function isUseServerModule(code: string): boolean {
  return USE_SERVER.test(code);
}

export function actionId(file: string, name: string): string {
  return createHash("sha256").update(`${file}#${name}`).digest("base64url").slice(0, 16);
}

interface Binding {
  exported: string;
  local: string;
}

// Nós ESTree mínimos usados aqui.
interface Node {
  type: string;
  [key: string]: unknown;
}

function nameOf(node: Node): string {
  if (node.type === "Identifier") return node.name as string;
  if (node.type === "Literal") return String(node.value);
  throw new Error(`export inesperado: ${node.type}`);
}

function exportedBindings(code: string, file: string): Binding[] {
  const program = parseAst(code) as unknown as { body: Node[] };
  const bindings: Binding[] = [];
  const fail = (message: string): never => {
    throw new Error(`${file}: ${message} em módulo "use server"; use \`export const nome = action(...)\``);
  };
  for (const node of program.body) {
    if (node.type === "ExportDefaultDeclaration") fail("export default não é suportado");
    if (node.type === "ExportAllDeclaration") fail("export * não é suportado");
    if (node.type !== "ExportNamedDeclaration") continue;
    if (node.source) fail("reexportar de outro módulo não é suportado");
    const declaration = node.declaration as Node | null;
    if (declaration) {
      if (declaration.type === "VariableDeclaration") {
        for (const declarator of declaration.declarations as Node[]) {
          const id = declarator.id as Node;
          if (id.type !== "Identifier") fail("desestruturação no export não é suportada");
          bindings.push({ exported: id.name as string, local: id.name as string });
        }
      } else if (declaration.id) {
        const name = nameOf(declaration.id as Node);
        bindings.push({ exported: name, local: name });
      }
      continue;
    }
    for (const specifier of node.specifiers as Node[]) {
      bindings.push({ exported: nameOf(specifier.exported as Node), local: nameOf(specifier.local as Node) });
    }
  }
  return bindings;
}

export function transformUseServer(code: string, file: string, server: boolean): string {
  const bindings = exportedBindings(code, file).map((b) => ({ ...b, id: actionId(file, b.exported) }));
  if (server) {
    const entries = bindings
      .map((b) => `${JSON.stringify(b.id)}: [${JSON.stringify(b.exported)}, ${b.local}]`)
      .join(", ");
    return [
      code,
      `import { registerActions as __oxact_registerActions } from "@oxact/server/actions";`,
      `__oxact_registerActions(${JSON.stringify(file)}, { ${entries} });`,
      "",
    ].join("\n");
  }
  return [
    `import { createServerReference } from "@oxact/client/actions";`,
    ...bindings.map(
      (b) =>
        `export const ${b.exported} = /*#__PURE__*/ createServerReference(${JSON.stringify(b.id)}, ${JSON.stringify(b.exported)});`,
    ),
    "",
  ].join("\n");
}
