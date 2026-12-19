// Varre `app/` e gera a tabela de rotas (ADR-0006: roteamento por arquivos).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type Segment =
  | { type: "static"; value: string }
  | { type: "dynamic"; name: string }
  | { type: "catchall"; name: string; optional: boolean };

const EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];
/** Arquivos cuja criação ou remoção muda a tabela de rotas. */
export const ROUTE_FILE =
  /^(page|page\.server|layout|loading|error|default|not-found|route|global-error|forbidden|unauthorized|proxy|sitemap|robots|manifest)\.(tsx|ts|jsx|js)$/;

/** Arquivos especiais da raiz de `app/` que viram rotas fixas (metadata). */
export const METADATA_FILES = [
  { name: "sitemap", path: "sitemap.xml" },
  { name: "robots", path: "robots.txt" },
  { name: "manifest", path: "manifest.webmanifest" },
] as const;

export interface LevelFiles {
  layout?: string;
  loading?: string;
  error?: string;
  /** `@slot` desta pasta: o layout dela recebe cada um como prop. */
  slots?: ScannedSlot[];
  /** `default.tsx`: o `children` numa URL que só existe num slot desta pasta. */
  default?: string;
}

/** Uma página dentro de um slot (`@modal/foto/[id]/page.tsx`). */
export interface ScannedSlotRoute {
  /** Caminho de exibição da URL que a página casa (absoluto, como as rotas). */
  path: string;
  /** Segmentos absolutos: os da pasta do slot mais os de dentro dele. */
  segments: Segment[];
  /** Layouts, loading e error de dentro do slot. */
  levels: LevelFiles[];
  page: string;
  server?: string;
  /** Rota interceptada (`(.)`, `(..)`, `(...)`): só na navegação no cliente. */
  intercept: boolean;
}

/** Um slot (`@modal`) de rotas paralelas. */
export interface ScannedSlot {
  /** Identificador estável: a pasta relativa a `app/` (`galeria/@modal`). */
  id: string;
  /** Nome da prop no layout (`modal`). */
  name: string;
  /** `default.tsx` (obrigatório, como no Next 16). */
  default: string;
  routes: ScannedSlotRoute[];
  intercepts: ScannedSlotRoute[];
}

export type RouteKind = "page" | "route" | "file";

export interface ScannedRoute {
  path: string;
  segments: Segment[];
  levels: LevelFiles[];
  kind: RouteKind;
  /** `page.tsx` (páginas), `route.ts` (route handlers) ou o arquivo de metadata. */
  page: string;
  /** `page.server.ts`: loader e cache da rota. Só entra no bundle do servidor. */
  server?: string;
}

export interface ScannedApp {
  routes: ScannedRoute[];
  /** Todos os slots, na ordem da varredura. */
  slots: ScannedSlot[];
  rootLayout: string;
  notFound?: string;
  globalError?: string;
  forbidden?: string;
  unauthorized?: string;
  /** `app/proxy.ts`: roda antes do SSR e dos route handlers. */
  proxy?: string;
}

function findFile(dir: string, name: string): string | undefined {
  for (const ext of EXTENSIONS) {
    const file = join(dir, name + ext);
    if (existsSync(file)) return file;
  }
  return undefined;
}

function parseSegment(name: string): Segment | null {
  if (/^\(.+\)$/.test(name)) return null; // grupo: não entra na URL
  let m = /^\[\[\.\.\.([A-Za-z_$][\w$]*)\]\]$/.exec(name);
  if (m) return { type: "catchall", name: m[1], optional: true };
  m = /^\[\.\.\.([A-Za-z_$][\w$]*)\]$/.exec(name);
  if (m) return { type: "catchall", name: m[1], optional: false };
  m = /^\[([A-Za-z_$][\w$]*)\]$/.exec(name);
  if (m) return { type: "dynamic", name: m[1] };
  if (/[[\]]/.test(name)) throw new Error(`segmento de rota inválido: "${name}"`);
  return { type: "static", value: name };
}

function displayPath(segments: Segment[]): string {
  const parts = segments.map((s) =>
    s.type === "static" ? s.value : s.type === "dynamic" ? `[${s.name}]` : s.optional ? `[[...${s.name}]]` : `[...${s.name}]`,
  );
  return `/${parts.join("/")}`;
}

/**
 * Peso por segmento: estático > dinâmico > catch-all > fim da rota > catch-all
 * opcional. O fim da rota vence o catch-all opcional: `/docs` é mais
 * específica que `/docs/[[...slug]]` (as duas no mesmo app são erro de build).
 */
const END = 1;
function score(segments: Segment[]): number[] {
  return segments.map((s) => (s.type === "static" ? 4 : s.type === "dynamic" ? 3 : s.optional ? 0 : 2));
}

function compareRoutes(a: { segments: Segment[] }, b: { segments: Segment[] }): number {
  const sa = score(a.segments);
  const sb = score(b.segments);
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i] ?? END;
    const y = sb[i] ?? END;
    if (x !== y) return y - x;
  }
  return 0;
}

/**
 * Chaves que a rota ocupa: duas rotas com uma chave em comum casam as mesmas
 * URLs. Os nomes dos parâmetros não contam; o catch-all opcional também ocupa
 * o caminho do pai (casa com zero segmentos) e o lugar de um catch-all.
 */
export function conflictKeys(segments: Segment[]): string[] {
  const parts = segments.map((s) =>
    s.type === "static" ? s.value : s.type === "dynamic" ? "[]" : s.optional ? "[[...]]" : "[...]",
  );
  const key = (list: string[]) => `/${list.join("/")}`;
  const last = segments.at(-1);
  if (last?.type !== "catchall" || !last.optional) return [key(parts)];
  const parent = parts.slice(0, -1);
  return [key(parts), key([...parent, "[...]"]), key(parent)];
}

function rel(root: string, file: string): string {
  return relative(root, file).split(sep).join("/");
}

/** `(.)`, `(..)`, `(..)(..)` ou `(...)` no início do nome da pasta. */
const INTERCEPT = /^((?:\(\.\.\))+|\(\.\)|\(\.\.\.\))(.+)$/;
const SLOT_NAME = /^@([A-Za-z_$][\w$]*)$/;

export function scanApp(appDir: string): ScannedApp {
  const rootLayout = findFile(appDir, "layout");
  if (!rootLayout) {
    throw new Error(`${relative(process.cwd(), appDir)}/layout.tsx é obrigatório (ele renderiza <html>)`);
  }
  const routes: ScannedRoute[] = [];
  const slots: ScannedSlot[] = [];
  /** Slot → os níveis do children até a pasta dele (para as URLs que só existem no slot). */
  const slotParents = new Map<ScannedSlot, { dir: string; levels: LevelFiles[] }>();
  const where = (dir: string) => rel(appDir, dir) || ".";

  /** Uma pasta dentro de um slot. `intercept`: já passou por um `(.)`. */
  const walkSlot = (
    slot: ScannedSlot,
    dir: string,
    segments: Segment[],
    levels: LevelFiles[],
    intercept: boolean,
  ) => {
    const here = [...levels, { layout: findFile(dir, "layout"), loading: findFile(dir, "loading"), error: findFile(dir, "error") }];
    const page = findFile(dir, "page");
    const handler = findFile(dir, "route");
    if (handler) throw new Error(`${rel(appDir, handler)}: route.ts dentro de um slot não é suportado`);
    if (page) {
      const route: ScannedSlotRoute = {
        path: displayPath(segments),
        segments,
        levels: here,
        page,
        server: findFile(dir, "page.server"),
        intercept,
      };
      (intercept ? slot.intercepts : slot.routes).push(route);
    }
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith("_") || name.startsWith(".") || name === "node_modules") continue;
      const child = join(dir, name);
      if (!statSync(child).isDirectory()) continue;
      if (name.startsWith("@")) {
        throw new Error(`${rel(appDir, child)}: slot dentro de slot não é suportado`);
      }
      const marker = INTERCEPT.exec(name);
      if (marker) {
        if (intercept) throw new Error(`${rel(appDir, child)}: interceptação dentro de outra interceptação`);
        const [, prefix, rest] = marker;
        let base: Segment[];
        if (prefix === "(.)") base = segments;
        else if (prefix === "(...)") base = [];
        else {
          const up = prefix.length / 4;
          if (up > segments.length) {
            throw new Error(`${rel(appDir, child)}: ${prefix} sobe além da raiz do app`);
          }
          base = segments.slice(0, segments.length - up);
        }
        const segment = parseSegment(rest);
        if (!segment) throw new Error(`${rel(appDir, child)}: a interceptação precisa de um segmento de URL depois de ${prefix}`);
        walkSlot(slot, child, [...base, segment], here, true);
        continue;
      }
      const segment = parseSegment(name);
      walkSlot(slot, child, segment ? [...segments, segment] : segments, here, intercept);
    }
  };

  const walk = (dir: string, segments: Segment[], levels: LevelFiles[]) => {
    const level: LevelFiles = {
      layout: findFile(dir, "layout"),
      loading: findFile(dir, "loading"),
      error: findFile(dir, "error"),
      default: findFile(dir, "default"),
    };
    const here = [...levels, level];
    const page = findFile(dir, "page");
    const handler = findFile(dir, "route");
    if (page && handler) {
      throw new Error(
        `${displayPath(segments)}: page e route no mesmo segmento (${rel(appDir, page)} e ${rel(appDir, handler)}); use só um`,
      );
    }
    if (page) {
      const server = findFile(dir, "page.server");
      routes.push({ path: displayPath(segments), segments, levels: here, kind: "page", page, server });
    } else if (handler) {
      routes.push({ path: displayPath(segments), segments, levels: here, kind: "route", page: handler });
    }

    const names = readdirSync(dir).sort();
    // Slots primeiro: o nível precisa deles antes de as rotas filhas o copiarem.
    for (const name of names) {
      if (!name.startsWith("@")) continue;
      const child = join(dir, name);
      if (!statSync(child).isDirectory()) continue;
      const slotName = SLOT_NAME.exec(name)?.[1];
      if (!slotName) throw new Error(`${rel(appDir, child)}: nome de slot inválido (use @nome, um identificador)`);
      if (slotName === "children") throw new Error(`${rel(appDir, child)}: @children é reservado (é o próprio children)`);
      if (!level.layout) {
        throw new Error(`${rel(appDir, child)}: o slot precisa de um layout.tsx em ${where(dir)}/ (é ele que recebe a prop ${slotName})`);
      }
      const fallback = findFile(child, "default");
      if (!fallback) {
        throw new Error(
          `${rel(appDir, child)}: falta default.tsx. Todo slot precisa de um (como no Next 16): é o que ele mostra quando a URL não casa nenhuma página dele`,
        );
      }
      const slot: ScannedSlot = { id: rel(appDir, child), name: slotName, default: fallback, routes: [], intercepts: [] };
      walkSlot(slot, child, segments, [], false);
      slot.routes.sort(compareRoutes);
      slot.intercepts.sort(compareRoutes);
      (level.slots ??= []).push(slot);
      slots.push(slot);
      slotParents.set(slot, { dir, levels: here });
    }

    for (const name of names) {
      if (name.startsWith("_") || name.startsWith(".") || name.startsWith("@") || name === "node_modules") continue;
      const child = join(dir, name);
      if (!statSync(child).isDirectory()) continue;
      if (INTERCEPT.test(name)) {
        throw new Error(`${rel(appDir, child)}: rota interceptada fora de um slot não é suportada; ponha-a num slot (ex.: @modal/${name})`);
      }
      const segment = parseSegment(name);
      walk(child, segment ? [...segments, segment] : segments, here);
    }
  };
  walk(appDir, [], []);

  const rootLevel: LevelFiles[] = [{ layout: rootLayout }];
  for (const special of METADATA_FILES) {
    const file = findFile(appDir, special.name);
    if (!file) continue;
    const segments: Segment[] = [{ type: "static", value: special.path }];
    routes.push({ path: displayPath(segments), segments, levels: rootLevel, kind: "file", page: file });
  }

  const seen = new Map<string, ScannedRoute>();
  for (const route of routes) {
    const catchall = route.segments.findIndex((s) => s.type === "catchall");
    if (catchall !== -1 && catchall !== route.segments.length - 1) {
      throw new Error(`${route.path}: catch-all precisa ser o último segmento`);
    }
    for (const key of conflictKeys(route.segments)) {
      const other = seen.get(key);
      if (other && other !== route) {
        const optional = [other, route].find((r) => {
          const last = r.segments.at(-1);
          return last?.type === "catchall" && last.optional;
        });
        const detail = optional
          ? ` (o catch-all opcional ${optional.path} também casa ${displayPath(optional.segments.slice(0, -1))})`
          : "";
        throw new Error(
          `rotas em conflito para ${route.path}: ${rel(appDir, other.page)} e ${rel(appDir, route.page)}${detail}`,
        );
      }
      seen.set(key, route);
    }
  }
  // URLs que só existem num slot: o children mostra o `default.tsx` da pasta
  // do slot (como no Next). Sem ele, a URL não teria o que pôr no children.
  for (const slot of slots) {
    const parent = slotParents.get(slot) as { dir: string; levels: LevelFiles[] };
    for (const route of slot.routes) {
      if (conflictKeys(route.segments).some((key) => seen.has(key))) continue;
      const fallback = parent.levels.at(-1)?.default;
      if (!fallback) {
        throw new Error(
          `${route.path}: a URL existe só no slot @${slot.name} (${rel(appDir, route.page)}); crie ${where(parent.dir)}/default.tsx para o children`,
        );
      }
      const synthetic: ScannedRoute = { path: route.path, segments: route.segments, levels: parent.levels, kind: "page", page: fallback };
      routes.push(synthetic);
      for (const key of conflictKeys(route.segments)) seen.set(key, synthetic);
    }
    for (const route of slot.intercepts) {
      if (!conflictKeys(route.segments).some((key) => seen.get(key)?.kind === "page")) {
        throw new Error(
          `${rel(appDir, route.page)}: intercepta ${route.path}, mas essa rota não existe como página (abrir a URL direto daria 404)`,
        );
      }
    }
  }
  routes.sort(compareRoutes);
  return {
    routes,
    slots,
    rootLayout,
    notFound: findFile(appDir, "not-found"),
    globalError: findFile(appDir, "global-error"),
    forbidden: findFile(appDir, "forbidden"),
    unauthorized: findFile(appDir, "unauthorized"),
    proxy: findFile(appDir, "proxy"),
  };
}

/** Exporta `name` (função ou constante)? Detecção textual, sem avaliar o módulo. */
export function exportsName(file: string | undefined, name: string): boolean {
  if (!file) return false;
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const pattern = new RegExp(
    `export\\s+(?:async\\s+)?(?:function\\*?|const|let|var)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`,
  );
  return pattern.test(source);
}

export interface RoutesModuleOptions {
  /**
   * Modo RSC (ADR-0014): `components` é a tabela do grafo rsc (layouts,
   * páginas, loading, error e especiais, sem `page.server`, route handlers nem
   * proxy); `server` é a do grafo ssr (só o resto). O SSR junta as duas.
   */
  part?: "components" | "server";
  /**
   * O servidor decide toda navegação (proxy ou regras da config): o cliente
   * pergunta antes de renderizar qualquer rota.
   */
  serverFirst?: boolean;
}

/**
 * Gera o módulo da tabela. No servidor os módulos são importados direto (um
 * bundle só, sem I/O); no cliente cada arquivo vira um chunk carregado sob
 * demanda. Route handlers e arquivos de metadata só existem no servidor.
 */
export function generateRoutesModule(
  app: ScannedApp,
  root: string,
  server: boolean,
  options: RoutesModuleOptions = {},
): string {
  const ids = new Map<string, string>();
  const imports: string[] = [];
  const part = options.part;
  // Arquivos de componentes (layout, página...) e de servidor (page.server,
  // route.ts, proxy): no modo RSC cada grafo importa só a sua parte.
  const component = (file: string | undefined) => (part === "server" ? undefined : file);
  const serverOnly = (file: string | undefined) => (part === "components" ? undefined : file);
  const ref = (file: string | undefined) => {
    if (!file) return "undefined";
    let id = ids.get(file);
    if (!id) {
      id = `m${ids.size}`;
      ids.set(file, id);
      const url = JSON.stringify(`/${rel(root, file)}`);
      imports.push(server ? `import * as ${id} from ${url};` : `const ${id} = () => import(${url});`);
    }
    return id;
  };
  const files = (list: (string | undefined)[]) =>
    JSON.stringify(list.filter((f): f is string => Boolean(f)).map((f) => rel(root, f)));

  const serverFirst = Boolean(options.serverFirst || app.proxy);
  // Slots (rotas paralelas): uma constante cada, compartilhada pelas rotas.
  const slotIds = new Map<ScannedSlot, string>();
  const slotDecls: string[] = [];
  const plainLevel = (l: LevelFiles) =>
    `{ layout: ${ref(component(l.layout))}, loading: ${ref(component(l.loading))}, error: ${ref(component(l.error))} }`;
  const slotRoute = (route: ScannedSlotRoute) => {
    const levels = route.levels.map(plainLevel).join(", ");
    const head = `path: ${JSON.stringify(route.path)}, segments: ${JSON.stringify(route.segments)}`;
    const routeFiles = files([...route.levels.flatMap((l) => [l.layout, l.loading, l.error]), route.page]);
    const serverModule = server
      ? `, server: ${ref(serverOnly(route.server))}`
      : `, hasLoader: ${Boolean(route.server) || serverFirst}`;
    return `{ ${head}, intercept: ${route.intercept}, levels: [${levels}], page: ${ref(component(route.page))}, files: ${routeFiles}${serverModule} }`;
  };
  const slotRef = (slot: ScannedSlot) => {
    let id = slotIds.get(slot);
    if (!id) {
      id = `s${slotIds.size}`;
      slotIds.set(slot, id);
      slotDecls.push(
        `const ${id} = { id: ${JSON.stringify(slot.id)}, name: ${JSON.stringify(slot.name)}, default: ${ref(component(slot.default))}, ` +
          `files: ${files([slot.default])}, routes: [${slot.routes.map(slotRoute).join(", ")}], intercepts: [${slot.intercepts.map(slotRoute).join(", ")}] };`,
      );
    }
    return id;
  };
  const level = (l: LevelFiles) => {
    if (!l.slots?.length) return plainLevel(l);
    const slots = l.slots.map((slot) => `${JSON.stringify(slot.name)}: ${slotRef(slot)}`).join(", ");
    return `${plainLevel(l).slice(0, -2)}, slots: { ${slots} } }`;
  };
  /** Arquivos que o slot mostra no carregamento da URL (o default ou a página que casa). */
  const slotFiles = (route: ScannedRoute) =>
    route.levels.flatMap((l) =>
      (l.slots ?? []).flatMap((slot) => {
        const keys = new Set(conflictKeys(route.segments));
        const page = slot.routes.find((r) => conflictKeys(r.segments).some((key) => keys.has(key)));
        return page ? [...page.levels.flatMap((x) => [x.layout, x.loading, x.error]), page.page] : [slot.default];
      }),
    );
  const routes = app.routes
    .filter((route) => server || route.kind === "page")
    .map((route) => {
      const levels = route.levels.map(level).join(", ");
      const head = `path: ${JSON.stringify(route.path)}, segments: ${JSON.stringify(route.segments)}`;
      if (route.kind !== "page") {
        return `{ ${head}, kind: ${JSON.stringify(route.kind)}, levels: [${levels}], handler: ${ref(serverOnly(route.page))}, files: [] }`;
      }
      const routeFiles = files([
        ...route.levels.flatMap((l) => [l.layout, l.loading, l.error]),
        ...slotFiles(route),
        route.page,
      ]);
      let serverModule: string;
      if (server) {
        serverModule = `, server: ${ref(serverOnly(route.server))}`;
      } else {
        // O cliente só sabe que existe algo a buscar no servidor antes de
        // renderizar; o módulo `page.server` nunca é importado lá.
        const chain = [...route.levels.map((l) => l.layout), route.page];
        const dynamicMetadata = chain.some((file) => exportsName(file, "generateMetadata"));
        const policy = chain.slice(0, -1).some((file) => exportsName(file, "policy"));
        const hasLoader = Boolean(route.server) || dynamicMetadata || policy || serverFirst;
        serverModule = `, hasLoader: ${hasLoader}`;
      }
      return `{ ${head}, levels: [${levels}], page: ${ref(component(route.page))}, files: ${routeFiles}${serverModule} }`;
    });
  const rootLayout = ref(component(app.rootLayout));
  const notFound = ref(component(app.notFound));
  const globalError = ref(component(app.globalError));
  const forbidden = ref(component(app.forbidden));
  const unauthorized = ref(component(app.unauthorized));
  const proxy = server ? ref(serverOnly(app.proxy)) : "undefined";

  return [
    ...imports,
    ...slotDecls,
    "export default {",
    `  routes: [\n    ${routes.join(",\n    ")}\n  ],`,
    `  rootLayout: ${rootLayout},`,
    `  notFound: ${notFound},`,
    `  globalError: ${globalError},`,
    `  forbidden: ${forbidden},`,
    `  unauthorized: ${unauthorized},`,
    ...(server ? [`  proxy: ${proxy},`] : [`  serverFirst: ${serverFirst},`]),
    `  rootFiles: ${files([app.rootLayout, app.notFound])},`,
    // Arquivos das páginas especiais (CSS e preload só quando aparecem).
    `  specialFiles: { globalError: ${files([app.globalError])}, forbidden: ${files([app.forbidden])}, unauthorized: ${files([app.unauthorized])} },`,
    "};",
  ].join("\n");
}
