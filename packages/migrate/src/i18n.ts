// i18n do Next → `i18n` do `oxact.config.ts` (negociação em Rust).
//
// Dois caminhos no Next:
// - Pages Router: `i18n` no `next.config` (`locales`, `defaultLocale`,
//   `domains`, `localeDetection`). O padrão vai sem prefixo e o cookie é o
//   `NEXT_LOCALE`.
// - App Router: `app/[lang]/...` e um middleware que lê o `Accept-Language`
//   (e às vezes o cookie `NEXT_LOCALE`) e redireciona para `/<locale>/...`.
//   Ali todo caminho leva o prefixo, inclusive o do padrão (`prefixDefault`).
//
// Quando o middleware só faz a negociação, ele sai (o Rust faz o mesmo antes
// do proxy); quando faz mais coisas, fica, e a parte do idioma deixa de rodar
// (o caminho já chega com o locale).

import { dirname, join, normalize } from "node:path";
import { literalValue, type Node, parse, type Program, walk } from "./ast.ts";
import type { Project } from "./project.ts";
import type { Report } from "./report.ts";

export interface I18nOptions {
  locales: string[];
  defaultLocale: string;
  prefixDefault?: boolean;
  localeDetection?: boolean;
  cookie?: string;
  param?: string;
  domains?: { domain: string; defaultLocale: string }[];
}

/** `i18n` do `next.config` (Pages Router). */
export function translateNextI18n(value: unknown, report: Report): I18nOptions | null {
  const raw = value as { locales?: unknown; defaultLocale?: unknown; domains?: unknown; localeDetection?: unknown } | null;
  if (!raw || !Array.isArray(raw.locales) || typeof raw.defaultLocale !== "string") {
    report.manual("next.config", "i18n sem locales/defaultLocale: defina i18n no oxact.config.ts");
    return null;
  }
  const out: I18nOptions = {
    locales: raw.locales.map(String),
    defaultLocale: raw.defaultLocale,
    // O Pages Router honra o cookie NEXT_LOCALE sozinho: os usuários já o têm.
    cookie: "NEXT_LOCALE",
  };
  if (raw.localeDetection === false) out.localeDetection = false;
  if (Array.isArray(raw.domains)) {
    out.domains = (raw.domains as { domain: string; defaultLocale: string; locales?: string[]; http?: boolean }[]).map((domain) => {
      if (domain.locales || domain.http) report.change("next.config", `i18n.domains (${domain.domain}): só domain e defaultLocale valem no oxact`);
      return { domain: domain.domain, defaultLocale: domain.defaultLocale };
    });
  }
  report.auto("next.config", `i18n (${out.locales.join(", ")}) → i18n no oxact.config.ts, com o cookie NEXT_LOCALE`);
  report.manual(
    "next.config",
    "i18n do Pages Router: no oxact as páginas traduzidas ficam em app/[lang]/ (o i18n do App Router); mova-as para lá",
  );
  return out;
}

export interface MiddlewareI18n {
  options: I18nOptions;
  /** O middleware só negocia o idioma (pode sair). */
  localeOnly: boolean;
}

const ACCEPT = /accept-language/i;

/** `locales` e `defaultLocale` literais num arquivo (`const locales = [...]` ou `{ locales: [...], defaultLocale }`). */
function findLocales(program: Program): { locales?: string[]; defaultLocale?: string } {
  const out: { locales?: string[]; defaultLocale?: string } = {};
  const take = (name: string, value: Node | undefined) => {
    const literal = literalValue(value);
    if (!literal.ok) return;
    if (name === "locales" && Array.isArray(literal.value) && literal.value.every((item) => typeof item === "string")) out.locales ??= literal.value as string[];
    if (name === "defaultLocale" && typeof literal.value === "string") out.defaultLocale ??= literal.value;
    if (literal.value && typeof literal.value === "object" && !Array.isArray(literal.value)) {
      const object = literal.value as { locales?: unknown; defaultLocale?: unknown };
      if (Array.isArray(object.locales) && object.locales.every((item) => typeof item === "string")) out.locales ??= object.locales as string[];
      if (typeof object.defaultLocale === "string") out.defaultLocale ??= object.defaultLocale;
    }
  };
  walk(program, (node) => {
    if (node.type === "VariableDeclarator" && (node.id as Node).type === "Identifier") take((node.id as Node).name as string, node.init as Node | undefined);
    if (node.type === "Property" && !node.computed) take(((node.key as Node).name ?? (node.key as Node).value) as string, node.value as Node);
  });
  return out;
}

/** O middleware faz algo além de negociar o idioma? */
function doesMore(code: string, program: Program): boolean {
  let more = false;
  walk(program, (node) => {
    if (node.type !== "MemberExpression" || node.computed) return;
    const property = (node.property as Node).name as string;
    // Mexer em cookies, headers ou reescrever: trabalho que não é só o idioma.
    if (["set", "append", "delete"].includes(property)) {
      const object = code.slice((node.object as Node).start, (node.object as Node).end);
      if (/cookies|headers/.test(object) && !/NEXT_LOCALE/.test(code.slice(node.start, node.end + 40))) more = true;
    }
    if (["rewrite", "json"].includes(property)) more = true;
  });
  // Condições sobre caminhos que não são do idioma (auth, painéis...).
  const conditions = [...code.matchAll(/startsWith\(\s*["'`]([^"'`]+)["'`]/g)].map((match) => match[1]);
  if (conditions.some((path) => path.startsWith("/") && path !== "/" && !path.includes("${") && !path.startsWith("/_next") && !path.startsWith("/api"))) more = true;
  return more;
}

/**
 * App Router: `app/[lang]` (ou outro nome) na raiz e um middleware que lê o
 * `Accept-Language`. Devolve a config do i18n, ou `null` se não é esse padrão.
 */
export function detectMiddlewareI18n(project: Project, appDir: string, middleware: string | undefined, report: Report): MiddlewareI18n | null {
  if (!middleware) return null;
  const roots = new Set(
    project
      .files(appDir)
      .map((file) => file.slice(appDir.length + 1).split("/")[0])
      .filter((segment) => /^\[[a-zA-Z_]\w*\]$/.test(segment)),
  );
  if (roots.size !== 1) return null;
  const param = [...roots][0].slice(1, -1);
  const code = project.read(middleware) ?? "";
  if (!ACCEPT.test(code) && !/negotiator|intl-localematcher/i.test(code)) return null;
  let program: Program;
  try {
    program = parse(code, middleware);
  } catch {
    return null;
  }
  // `locales`/`defaultLocale` no middleware ou num arquivo que ele importa (`i18n-config.ts`).
  let found = findLocales(program);
  for (const node of program.body) {
    if (found.locales && found.defaultLocale) break;
    if (node.type !== "ImportDeclaration") continue;
    const source = (node.source as Node).value as string;
    const base = source.startsWith(".") ? normalize(join(dirname(middleware), source)) : source.startsWith("@/") ? source.slice(2) : null;
    if (!base) continue;
    for (const candidate of [base, `${base}.ts`, `${base}.js`, `${base}/index.ts`]) {
      const text = project.read(candidate);
      if (text === null) continue;
      try {
        const more = findLocales(parse(text, candidate));
        found = { locales: found.locales ?? more.locales, defaultLocale: found.defaultLocale ?? more.defaultLocale };
      } catch {
        // Segue com o que tiver.
      }
      break;
    }
  }
  if (!found.locales?.length) {
    report.manual(middleware, `o middleware negocia o idioma para app/[${param}], mas não achei a lista de locales: defina i18n no oxact.config.ts`);
    return null;
  }
  const options: I18nOptions = {
    locales: found.locales,
    defaultLocale: found.defaultLocale ?? found.locales[0],
    // No padrão do App Router todo caminho leva o prefixo, inclusive o do padrão.
    prefixDefault: true,
  };
  if (param !== "lang") options.param = param;
  if (/NEXT_LOCALE/.test(code)) options.cookie = "NEXT_LOCALE";
  report.auto(
    middleware,
    `negociação de idioma (app/[${param}], ${options.locales.join(", ")}) → i18n no oxact.config.ts, feita em Rust antes do proxy (prefixDefault: true, como no middleware)`,
  );
  if (options.cookie) report.change(middleware, "o cookie NEXT_LOCALE continua valendo: i18n.cookie = \"NEXT_LOCALE\" (o padrão do oxact é OXACT_LOCALE)");
  return { options, localeOnly: !doesMore(code, program) };
}
