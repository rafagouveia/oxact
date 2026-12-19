// `middleware.ts` (ou o `proxy.ts` da raiz do Next 16) → `app/proxy.ts`.
//
// - `export function middleware` vira `export function proxy`;
// - os imports relativos são recalculados para a pasta nova;
// - o `matcher` fica no `config` quando o matcher do oxact (em Rust, sem
//   lookahead) entende; o clássico `/((?!api|_next/static|...).*)` vira um
//   teste em JS no começo do proxy, com o mesmo significado.

import { dirname, join, normalize } from "node:path";
import { applyEdits, type Edit } from "@oxact/next/transform";
import { literalValue, type Node, parse } from "./ast.ts";
import { relativeImport } from "./project.ts";
import type { Report } from "./report.ts";

const LOOKAROUND = /\(\?<?[=!]/;

/** O mesmo padrão do Next que `crates/server/src/config.rs` compila, como RegExp do JS. */
export function matcherSource(source: string): string {
  if (!source.startsWith("/")) throw new Error(`matcher ${JSON.stringify(source)}: precisa começar com /`);
  const chars = [...source];
  let out = "^";
  let i = 0;
  const escape = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  while (i < chars.length) {
    const c = chars[i];
    const slash = c === "/" && (chars[i + 1] === ":" || chars[i + 1] === "(");
    const start = slash ? i + 1 : i;
    if ((chars[start] === ":" || chars[start] === "(") && (slash || start === i)) {
      let j = start;
      if (chars[j] === ":") {
        j++;
        const begin = j;
        while (j < chars.length && /[A-Za-z0-9_]/.test(chars[j])) j++;
        if (j === begin) throw new Error(`matcher ${JSON.stringify(source)}: parâmetro sem nome`);
      }
      let inner = "[^/]+?";
      if (chars[j] === "(") {
        let depth = 0;
        const begin = j + 1;
        for (;;) {
          const ch = chars[j];
          if (ch === undefined) throw new Error(`matcher ${JSON.stringify(source)}: parêntese sem fechar`);
          if (ch === "\\") j++;
          else if (ch === "(") depth++;
          else if (ch === ")") {
            depth--;
            if (depth === 0) break;
          }
          j++;
        }
        inner = chars.slice(begin, j).join("");
        j++;
      }
      const modifier = "?*+".includes(chars[j] ?? "x") ? chars[j++] : null;
      const prefix = slash ? "/" : "";
      const repeated = `(?:${inner})(?:/(?:${inner}))*`;
      out +=
        modifier === null
          ? `${prefix}(${inner})`
          : modifier === "?"
            ? `(?:${prefix}(${inner}))?`
            : modifier === "*"
              ? `(?:${prefix}(${repeated}))?`
              : `${prefix}(${repeated})`;
      i = j;
      continue;
    }
    out += escape(c);
    i++;
  }
  if (!out.endsWith("/")) out += "/?";
  return `${out}$`;
}

export interface MiddlewareResult {
  code: string;
}

/** Converte o conteúdo do middleware, já no caminho novo (`to`). */
export function convertMiddleware(code: string, from: string, to: string, report: Report): string {
  const program = parse(code, from);
  const edits: Edit[] = [];
  const js = /\.[cm]?js$/.test(to);

  // Imports relativos: a pasta mudou.
  for (const node of program.body) {
    const source = node.source as Node | undefined;
    if (!source || typeof source.value !== "string" || !source.value.startsWith(".")) continue;
    const target = normalize(join(dirname(from), source.value));
    edits.push({ start: source.start, end: source.end, text: JSON.stringify(relativeImport(to, target)) });
  }

  // A função: `middleware` → `proxy` (ou a implementação, se o matcher virar teste em JS).
  let fnNode: { node: Node; id: Node | null; exportStart: number; kind: "function" | "const" | "default" } | null = null;
  for (const node of program.body) {
    const declaration = node.declaration as Node | undefined;
    if (node.type === "ExportNamedDeclaration" && declaration?.type === "FunctionDeclaration" && ["middleware", "proxy"].includes((declaration.id as Node).name as string)) {
      fnNode = { node: declaration, id: declaration.id as Node, exportStart: node.start, kind: "function" };
    } else if (node.type === "ExportNamedDeclaration" && declaration?.type === "VariableDeclaration") {
      const declarator = (declaration.declarations as Node[])[0];
      const id = declarator.id as Node;
      if (id.type === "Identifier" && ["middleware", "proxy"].includes(id.name as string)) fnNode = { node: declaration, id, exportStart: node.start, kind: "const" };
    } else if (node.type === "ExportDefaultDeclaration" && /Function/.test((declaration as Node).type)) {
      fnNode = { node: declaration as Node, id: ((declaration as Node).id as Node | null) ?? null, exportStart: node.start, kind: "default" };
    }
  }
  if (!fnNode) {
    report.manual(to, "não achei `export function middleware` (nem default): exporte uma função `proxy`");
    return applyEdits(code, edits);
  }

  // Matcher.
  let guard: string[] | null = null;
  for (const node of program.body) {
    const declaration = node.declaration as Node | undefined;
    if (node.type !== "ExportNamedDeclaration" || declaration?.type !== "VariableDeclaration") continue;
    const declarator = (declaration.declarations as Node[])[0];
    if ((declarator.id as Node).name !== "config") continue;
    const init = declarator.init as Node | undefined;
    const value = literalValue(init);
    if (!value.ok) {
      report.manual(to, "config do middleware não é literal: confira o matcher");
      break;
    }
    const matcher = (value.value as { matcher?: unknown }).matcher;
    const list = matcher === undefined ? [] : Array.isArray(matcher) ? matcher : [matcher];
    const sources = list.map((item) => (typeof item === "string" ? item : (item as { source?: string }).source ?? ""));
    if (!sources.some((source) => LOOKAROUND.test(source))) break;
    if (list.some((item) => typeof item !== "string")) {
      report.manual(to, "matcher com lookahead e has/missing: o matcher do oxact não tem lookahead; reescreva como teste no começo do proxy");
      break;
    }
    try {
      guard = sources.map(matcherSource);
    } catch (error) {
      report.manual(to, `matcher: ${(error as Error).message}`);
      break;
    }
    // O matcher sai do config (o proxy roda em todos os caminhos e testa em JS).
    const properties = (init as Node).properties as Node[];
    if (properties.length === 1) edits.push({ start: node.start, end: code[node.end] === "\n" ? node.end + 1 : node.end, text: "" });
    else {
      const property = properties.find((p) => ((p.key as Node).name ?? (p.key as Node).value) === "matcher") as Node;
      const end = code[property.end] === "," ? property.end + 1 : property.end;
      edits.push({ start: property.start, end, text: "" });
    }
    report.change(
      to,
      `matcher com lookahead (${sources.join(", ")}): o matcher do oxact roda em Rust, sem lookahead; o teste foi para o começo do proxy (o proxy roda em todos os caminhos que não são arquivos estáticos)`,
    );
  }

  const name = guard ? "nextMiddleware" : "proxy";
  const { node, id, exportStart, kind } = fnNode;
  if (guard) {
    // Tira o `export` e renomeia: o `proxy` exportado é o teste + a chamada.
    if (kind === "default") {
      edits.push({ start: exportStart, end: node.start, text: "" });
      if (id) edits.push({ start: id.start, end: id.end, text: name });
      else {
        const keyword = code.indexOf("function", node.start);
        edits.push({ start: keyword + "function".length, end: keyword + "function".length, text: ` ${name}` });
      }
    } else {
      edits.push({ start: exportStart, end: node.start, text: "" });
      edits.push({ start: (id as Node).start, end: (id as Node).end, text: name });
    }
    const typed = js ? "request" : "request: Request";
    edits.push({
      start: code.length,
      end: code.length,
      text: [
        "",
        "",
        "// O matcher do Next (com lookahead) testado em JS: o do oxact, em Rust, não tem lookahead.",
        `const NEXT_MATCHER = [${guard.map((source) => `new RegExp(${JSON.stringify(source)})`).join(", ")}];`,
        "",
        `export function proxy(${typed}) {`,
        "  if (!NEXT_MATCHER.some((pattern) => pattern.test(new URL(request.url).pathname))) return;",
        `  return ${name}(request${js ? "" : " as never"});`,
        "}",
        "",
      ].join("\n"),
    });
  } else if (id && id.name !== "proxy" && kind !== "default") {
    edits.push({ start: id.start, end: id.end, text: "proxy" });
  }
  report.auto(to, `${from} → ${to}${kind === "default" ? "" : " (export middleware → proxy)"}`);
  report.change(to, "o proxy não roda para arquivos estáticos (/assets, public/), só para páginas, route handlers e dados");
  const out = applyEdits(code, edits);
  return out.endsWith("\n") ? out.replace(/\n{3,}$/, "\n") : `${out}\n`;
}
