// SSG: quais URLs o `oxact build` pré-renderiza, e as regras de
// `generateStaticParams`, `dynamicParams` e `dynamic` do `page.server.ts`.
//
// - Build normal: as rotas que já podem sair do cache. Rotas sem parâmetros
//   com `cache` (ISR) ou `dynamic = "force-static"`, e as URLs listadas por
//   `generateStaticParams`. O HTML vai para o dist e o executável, e entra no
//   ISR já quente no boot.
// - `build --static`: todas as páginas, como o `output: 'export'` do Next. O
//   que exige servidor (action, route handler dinâmico, proxy, policy,
//   `headers()`) vira erro de build com a lista do que falta.

import type { Params, RouteDef, RouteTable, Segment, ServerModule, ServerRouteModule } from "@oxact/router";
import { i18nConfig, isLocalizedRoute, notFound } from "@oxact/router";
import { actionsManifest } from "./actions";

/** "Para sempre" no ISR: um ano (o mesmo teto do Rust). */
export const STATIC_REVALIDATE = 31_536_000;

/** O que o `page.server.ts` (ou `route.ts`) exporta além do loader. */
interface StaticExports {
  generateStaticParams?: () => unknown;
  dynamicParams?: boolean;
  dynamic?: "auto" | "force-static" | "force-dynamic";
}

function staticExports(route: RouteDef<ServerModule>): StaticExports {
  return ((route.kind ?? "page") === "page" ? route.server : route.handler) as StaticExports | undefined ?? {};
}

const hasParams = (segments: Segment[]) => segments.some((s) => s.type !== "static");

/**
 * Cache da página quando ela é estática sem declarar `cache`: com
 * `generateStaticParams` ou `dynamic = "force-static"`, o HTML não muda até um
 * `revalidatePath`/`revalidateTag` (ou um build novo).
 */
export function pageCache(server: ServerRouteModule | undefined): ServerRouteModule["cache"] {
  if (!server) return undefined;
  if (server.cache) return server.cache;
  const exports = server as StaticExports;
  if (exports.dynamic === "force-dynamic") return undefined;
  if (exports.dynamic === "force-static" || typeof exports.generateStaticParams === "function") {
    return { revalidate: STATIC_REVALIDATE };
  }
  return undefined;
}

/** Monta a URL de uma rota com os parâmetros (`/blog/[slug]` + `{slug: "a"}`). */
export function buildPath(route: { path: string; segments: Segment[] }, params: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const segment of route.segments) {
    if (segment.type === "static") {
      parts.push(segment.value);
      continue;
    }
    const value = params[segment.name];
    if (segment.type === "dynamic") {
      if (typeof value !== "string" && typeof value !== "number") {
        throw new Error(`${route.path}: generateStaticParams não deu o parâmetro "${segment.name}"`);
      }
      parts.push(encodeURIComponent(String(value)));
      continue;
    }
    const list = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
    if (list.length === 0 && !segment.optional) {
      throw new Error(`${route.path}: generateStaticParams não deu o catch-all "${segment.name}"`);
    }
    for (const item of list) parts.push(encodeURIComponent(String(item)));
  }
  return `/${parts.join("/")}`;
}

/**
 * i18n: a rota em `[lang]` sem outros parâmetros. O build a pré-renderiza em
 * cada locale sem precisar de `generateStaticParams`.
 */
function localeOnly(route: RouteDef<ServerModule>): boolean {
  return isLocalizedRoute(route) && route.segments.filter((s) => s.type !== "static").length === 1;
}

async function listedParams(route: RouteDef<ServerModule>): Promise<Record<string, unknown>[]> {
  const exports = staticExports(route);
  const i18n = isLocalizedRoute(route) ? i18nConfig() : null;
  if (typeof exports.generateStaticParams !== "function") {
    return i18n && localeOnly(route) ? i18n.locales.map((locale) => ({ [i18n.param]: locale })) : [];
  }
  const list = await exports.generateStaticParams();
  if (!Array.isArray(list)) throw new Error(`${route.path}: generateStaticParams precisa devolver uma lista`);
  if (!i18n) return list as Record<string, unknown>[];
  // Sem o locale na entrada: uma URL por locale (cada locale é outra entrada do ISR).
  return (list as Record<string, unknown>[]).flatMap((params) =>
    params[i18n.param] === undefined ? i18n.locales.map((locale) => ({ ...params, [i18n.param]: locale })) : [params],
  );
}

/** URLs permitidas com `dynamicParams = false` (calculadas uma vez por módulo). */
const allowed = new WeakMap<object, Promise<Set<string>>>();

/**
 * `export const dynamicParams = false`: parâmetro fora da lista de
 * `generateStaticParams` é 404 (sem rodar o loader).
 */
export async function assertStaticParams(route: RouteDef<ServerModule>, params: Params): Promise<void> {
  const exports = staticExports(route);
  if (exports.dynamicParams !== false || !hasParams(route.segments) || !route.server) return;
  let set = allowed.get(route.server);
  if (!set) {
    set = listedParams(route).then((list) => new Set(list.map((p) => buildPath(route, p))));
    allowed.set(route.server, set);
  }
  if (!(await set).has(buildPath(route, params))) notFound();
}

interface StaticPage {
  /** URL a renderizar. */
  path: string;
  /** Rota de origem (`/blog/[slug]`). */
  route: string;
}

interface StaticPlan {
  pages: StaticPage[];
  /** Rotas com PPR: o build pré-renderiza o shell para conferir (erro de build claro). */
  ppr: StaticPage[];
  /** Route handlers e arquivos de metadata (só no `--static`). */
  files: StaticPage[];
  /** Rotas que ficaram de fora do build normal, e por quê. */
  skipped: { route: string; reason: string }[];
  /** O que impede o `--static` (o app precisa de servidor). */
  blockers: string[];
}

function policyOf(route: RouteDef<ServerModule>): boolean {
  if (route.levels.some((level) => level.layout?.policy)) return true;
  return Boolean(route.server?.policy ?? route.handler?.policy);
}

/** O plano do pré-render. `exporting`: `oxact build --static`. */
export async function staticPlan(table: RouteTable<ServerModule>, exporting: boolean): Promise<StaticPlan> {
  const plan: StaticPlan = { pages: [], ppr: [], files: [], skipped: [], blockers: [] };
  const skip = (route: string, reason: string) => {
    if (exporting) plan.blockers.push(`${route}: ${reason}`);
    else plan.skipped.push({ route, reason });
  };
  for (const route of table.routes) {
    const kind = route.kind ?? "page";
    const exports = staticExports(route);
    if (kind === "file") {
      if (exporting) plan.files.push({ path: route.path, route: route.path });
      continue;
    }
    if (kind === "route") {
      if (!exporting) continue;
      const handler = route.handler ?? {};
      const methods = ["POST", "PUT", "PATCH", "DELETE"].filter((m) => typeof (handler as Record<string, unknown>)[m] === "function");
      if (exports.dynamic !== "force-static" || methods.length > 0 || hasParams(route.segments)) {
        plan.blockers.push(
          `${route.path}: route handler dinâmico (só GET com \`export const dynamic = "force-static"\` e sem parâmetros vira arquivo)`,
        );
      } else {
        plan.files.push({ path: route.path, route: route.path });
      }
      continue;
    }
    if (policyOf(route)) {
      skip(route.path, "tem policy (depende da sessão)");
      continue;
    }
    if (exports.dynamic === "force-dynamic") {
      skip(route.path, 'dynamic = "force-dynamic"');
      continue;
    }
    if (route.server?.ppr && !exporting) {
      // PPR: o shell vai para o cache do Rust no primeiro acesso (ou no
      // aquecimento); no build, só a conferência de que ele completa.
      if (!hasParams(route.segments)) plan.ppr.push({ path: route.path, route: route.path });
      else for (const params of await listedParams(route)) plan.ppr.push({ path: buildPath(route, params), route: route.path });
      continue;
    }
    if (localeOnly(route) && typeof exports.generateStaticParams !== "function") {
      const wanted = exporting || Boolean(route.server?.cache) || exports.dynamic === "force-static";
      if (!wanted) {
        plan.skipped.push({ route: route.path, reason: "dinâmica (sem cache, force-static ou generateStaticParams)" });
        continue;
      }
      for (const params of await listedParams(route)) plan.pages.push({ path: buildPath(route, params), route: route.path });
      continue;
    }
    if (hasParams(route.segments)) {
      if (typeof exports.generateStaticParams !== "function") {
        skip(route.path, "rota com parâmetros sem generateStaticParams");
        continue;
      }
      for (const params of await listedParams(route)) plan.pages.push({ path: buildPath(route, params), route: route.path });
      continue;
    }
    const wanted =
      exporting ||
      Boolean(route.server?.cache) ||
      exports.dynamic === "force-static" ||
      typeof exports.generateStaticParams === "function";
    if (wanted) plan.pages.push({ path: route.path, route: route.path });
    else plan.skipped.push({ route: route.path, reason: "dinâmica (sem cache, force-static ou generateStaticParams)" });
  }
  if (exporting) {
    const actions = actionsManifest();
    if (actions.length > 0) {
      plan.blockers.push(`server actions (${actions.map((a) => a.name).join(", ")})`);
    }
    if (table.proxy) plan.blockers.push("app/proxy.ts roda a cada requisição");
    const i18n = i18nConfig();
    if (i18n && (!i18n.prefixDefault || i18n.domains.length > 0)) {
      plan.blockers.push(
        "i18n com o locale padrão sem prefixo (ou com domains): o rewrite para o locale é feito pelo servidor; use prefixDefault: true no --static",
      );
    }
  }
  // A mesma URL listada duas vezes renderiza uma vez.
  const seen = new Set<string>();
  plan.pages = plan.pages.filter((page) => !seen.has(page.path) && seen.add(page.path));
  return plan;
}
