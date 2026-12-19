// Route handlers (`route.ts`), arquivos de metadata (`sitemap.ts`, `robots.ts`,
// `manifest.ts`), o proxy (`app/proxy.ts`) e o manifest de rotas que o Rust
// usa para checar método, corpo, rate limit, CSRF e policy antes do JS.

import {
  accessStatus,
  isNotFoundError,
  type Match,
  type Params,
  type ProxyModule,
  redirectTarget,
  type RouteDef,
  type RouteHandlerModule,
  type RouteTable,
  type ServerModule,
} from "@oxact/router";
import {
  createRequestContext,
  parseRawHeaders,
  parseSetCookie,
  type ResponseCookie,
  runWithRequest,
  serializeCookies,
} from "./headers";
import { proxyAction, proxyCookies } from "./proxy";
import { type WebSocketHandlers, websocketManifest } from "./websocket";

/** Sinal de uma renderização (o mesmo de `index.tsx`). */
export interface HandlerSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
}

/** Ponte com o Rust: o necessário para mandar uma resposta. */
export interface ResponseHost {
  chunk(id: number, data: Uint8Array | string): boolean | Promise<boolean>;
}

/** Corpo em streaming de um `Response`. */
export interface HandlerBody {
  pipe(host: ResponseHost, id: number, done: () => void, fail: (error: unknown) => void): void;
  cancel(reason?: unknown): void;
}

export interface HandlerResult {
  status: number;
  headers: [string, string][];
  /** JSON dos cookies para o Rust (vazio: nenhum). */
  cookies: string;
  body: HandlerBody;
}

export interface HandlerInput {
  url: string;
  method?: string;
  headers?: string;
}

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

const EMPTY: HandlerBody = { pipe: (_host, _id, done) => done(), cancel() {} };

/** Métodos que o `route.ts` atende (HEAD vem do GET; OPTIONS é automático). */
export function allowedMethods(module: RouteHandlerModule | undefined): string[] {
  const list: string[] = METHODS.filter((method) => typeof module?.[method] === "function");
  if (list.includes("GET") && !list.includes("HEAD")) list.push("HEAD");
  if (!list.includes("OPTIONS")) list.push("OPTIONS");
  return list;
}

/** Envia um `ReadableStream` ao Rust com backpressure; para se o cliente sair. */
function streamBody(stream: ReadableStream<Uint8Array | string>, signal: HandlerSignal): HandlerBody {
  const reader = stream.getReader();
  let cancelled = false;
  const cancel = (reason?: unknown) => {
    if (cancelled) return;
    cancelled = true;
    reader.cancel(reason).catch(() => {});
  };
  // Cliente desconectou ou estourou o tempo: o stream do app é cancelado
  // (o `cancel` do ReadableStream dele roda, ex.: para limpar um intervalo).
  signal.addEventListener("abort", () => cancel(signal.reason), { once: true });
  return {
    pipe(host, id, done, fail) {
      const pump = (): void => {
        reader.read().then(({ done: finished, value }) => {
          if (finished || cancelled) {
            done();
            return;
          }
          const sent = host.chunk(id, value);
          if (sent === true) {
            pump();
          } else if (sent === false) {
            cancel();
            done();
          } else {
            sent.then((ok) => {
              if (ok) pump();
              else {
                cancel();
                done();
              }
            }, fail);
          }
        }, fail);
      };
      pump();
    },
    cancel,
  };
}

/** `Response` → status, headers (sem `Set-Cookie`), cookies e corpo. */
export function fromResponse(
  response: Response,
  cookies: ResponseCookie[],
  signal: HandlerSignal,
  head: boolean,
): HandlerResult {
  const headers: [string, string][] = [];
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() !== "set-cookie") headers.push([name, value]);
  }
  const all = [...cookies];
  for (const line of response.headers.getSetCookie()) {
    const cookie = parseSetCookie(line);
    if (cookie) all.push(cookie);
  }
  let body = EMPTY;
  if (response.body) {
    if (head) response.body.cancel().catch(() => {});
    else body = streamBody(response.body, signal);
  }
  return { status: response.status, headers, cookies: serializeCookies(all), body };
}

function text(
  status: number,
  message: string,
  headers: [string, string][] = [],
  type = "text/plain; charset=utf-8",
): HandlerResult {
  return {
    status,
    headers: [["content-type", type], ...headers],
    cookies: "",
    body: {
      pipe(host, id, done, fail) {
        if (!message) return done();
        const sent = host.chunk(id, message);
        if (typeof sent === "boolean") done();
        else sent.then(() => done(), fail);
      },
      cancel() {},
    },
  };
}

/** URL absoluta da requisição, como o `Request` do fetch exige. */
export function absoluteUrl(path: string, headers: Headers): string {
  const host = headers.get("host") ?? "localhost";
  const proto = headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https" ? "https" : "http";
  return `${proto}://${host}${path}`;
}

/** Sinais do framework (redirect, notFound, forbidden...) dentro de um handler. */
function signalResponse(error: unknown): HandlerResult | null {
  const redirect = redirectTarget(error);
  if (redirect) return { ...text(redirect.status, ""), headers: [["location", redirect.url]] };
  if (isNotFoundError(error)) return text(404, "Not Found");
  const access = accessStatus(error);
  if (access) return text(access, access === 401 ? "Unauthorized" : "Forbidden");
  return null;
}

/** Executa um `route.ts`. */
export async function runRouteHandler(
  match: Match<ServerModule>,
  input: HandlerInput,
  body: Uint8Array | undefined,
  signal: HandlerSignal,
): Promise<HandlerResult> {
  const route = match.route;
  const module = route.handler ?? {};
  const method = (input.method ?? "GET").toUpperCase();
  let handler = (module as Record<string, unknown>)[method] as
    | ((request: Request, context: { params: Promise<Params> }) => unknown)
    | undefined;
  if (typeof handler !== "function" && method === "HEAD") handler = module.GET;
  if (typeof handler !== "function") {
    const allow = allowedMethods(module).join(", ");
    if (method === "OPTIONS") return { ...text(204, ""), headers: [["allow", allow]] };
    return text(405, "Method Not Allowed", [["allow", allow]]);
  }

  const context = createRequestContext(input.headers, true);
  const headers = parseRawHeaders(input.headers ?? "");
  const abort = new AbortController();
  if (signal.aborted) abort.abort(signal.reason);
  else signal.addEventListener("abort", () => abort.abort(signal.reason), { once: true });
  const request = new Request(absoluteUrl(input.url, headers), {
    method,
    headers,
    body: body && method !== "GET" && method !== "HEAD" ? (body as unknown as BodyInit) : undefined,
    signal: abort.signal,
  });

  let response: unknown;
  try {
    const call = handler;
    response = await runWithRequest(context, () => call(request, { params: Promise.resolve(match.params) }));
  } catch (error) {
    const handled = signalResponse(error);
    if (handled) return handled;
    throw error;
  }
  if (!(response instanceof Response)) {
    throw new TypeError(`${route.path}: ${method} precisa devolver um Response`);
  }
  return fromResponse(response, context.setCookies, signal, method === "HEAD");
}

// ---------------------------------------------------------------------------
// Arquivos de metadata
// ---------------------------------------------------------------------------

export interface SitemapEntry {
  url: string;
  lastModified?: string | Date;
  changeFrequency?: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
  priority?: number;
  alternates?: { languages?: Record<string, string> };
  images?: string[];
}
export type Sitemap = SitemapEntry[];

export interface RobotsRule {
  userAgent?: string | string[];
  allow?: string | string[];
  disallow?: string | string[];
  crawlDelay?: number;
}
export interface Robots {
  rules: RobotsRule | RobotsRule[];
  sitemap?: string | string[];
  host?: string;
}

export interface WebManifest {
  [key: string]: unknown;
  name?: string;
  short_name?: string;
  start_url?: string;
  display?: string;
  icons?: { src: string; sizes?: string; type?: string; purpose?: string }[];
}

function xml(value: string): string {
  return value.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function asList<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

export function sitemapXml(entries: Sitemap): string {
  const alternates = entries.some((e) => e.alternates?.languages);
  const images = entries.some((e) => e.images?.length);
  let out = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
  if (images) out += ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"';
  if (alternates) out += ' xmlns:xhtml="http://www.w3.org/1999/xhtml"';
  out += ">\n";
  for (const entry of entries) {
    out += `<url>\n<loc>${xml(entry.url)}</loc>\n`;
    for (const [lang, href] of Object.entries(entry.alternates?.languages ?? {})) {
      out += `<xhtml:link rel="alternate" hreflang="${xml(lang)}" href="${xml(href)}" />\n`;
    }
    for (const image of entry.images ?? []) out += `<image:image>\n<image:loc>${xml(image)}</image:loc>\n</image:image>\n`;
    if (entry.lastModified !== undefined) {
      const date = entry.lastModified instanceof Date ? entry.lastModified.toISOString() : String(entry.lastModified);
      out += `<lastmod>${xml(date)}</lastmod>\n`;
    }
    if (entry.changeFrequency) out += `<changefreq>${xml(entry.changeFrequency)}</changefreq>\n`;
    if (entry.priority !== undefined) out += `<priority>${entry.priority}</priority>\n`;
    out += "</url>\n";
  }
  return `${out}</urlset>\n`;
}

export function robotsTxt(robots: Robots): string {
  let out = "";
  for (const rule of asList(robots.rules)) {
    for (const agent of asList(rule.userAgent ?? "*")) out += `User-Agent: ${agent}\n`;
    for (const path of asList(rule.allow)) out += `Allow: ${path}\n`;
    for (const path of asList(rule.disallow)) out += `Disallow: ${path}\n`;
    if (rule.crawlDelay !== undefined) out += `Crawl-delay: ${rule.crawlDelay}\n`;
    out += "\n";
  }
  if (robots.host) out += `Host: ${robots.host}\n`;
  for (const sitemap of asList(robots.sitemap)) out += `Sitemap: ${sitemap}\n`;
  return out;
}

interface HostCache {
  get(key: string): string | null;
  set(key: string, json: string, ttlSecs: number, tags: string[]): void;
}

function hostCache(): HostCache | undefined {
  return (globalThis as unknown as { __oxact_host?: { cache?: HostCache } }).__oxact_host?.cache;
}

/** Um ano: "estático" até um deploy novo ou um `revalidatePath`. */
const FOREVER = 31_536_000;

/**
 * `sitemap.xml`, `robots.txt` e `manifest.webmanifest`. O resultado fica no
 * cache compartilhado do Rust (todas as threads) até `revalidate` segundos ou
 * um `revalidatePath`/`revalidateTag("oxact:metadata")`; em dev nunca.
 */
export async function runMetadataFile(
  route: RouteDef<ServerModule>,
  input: HandlerInput,
  production: boolean,
): Promise<HandlerResult> {
  const module = route.handler ?? {};
  const name = route.path.slice(1);
  const type = name.endsWith(".xml")
    ? "application/xml; charset=utf-8"
    : name.endsWith(".txt")
      ? "text/plain; charset=utf-8"
      : "application/manifest+json; charset=utf-8";
  const revalidate = module.revalidate === undefined || module.revalidate === false ? FOREVER : module.revalidate;
  const cache = production && revalidate > 0 ? hostCache() : undefined;
  const key = `rr:file:${route.path}`;
  const cacheControl: [string, string] = [
    "cache-control",
    production ? `public, max-age=0, s-maxage=${Math.min(revalidate, FOREVER)}` : "no-store",
  ];
  const hit = cache?.get(key);
  if (hit) return text(200, JSON.parse(hit) as string, [cacheControl], type);

  if (typeof module.default !== "function") throw new Error(`app/${name}: exporte uma função default`);
  const context = createRequestContext(input.headers, false);
  const fn = module.default;
  const data = await runWithRequest(context, () => fn());
  const body = name.endsWith(".xml")
    ? sitemapXml(data as Sitemap)
    : name.endsWith(".txt")
      ? robotsTxt(data as Robots)
      : JSON.stringify(data);
  if (cache && !context.dynamic) {
    // `path:` é a tag que o `revalidatePath` invalida.
    cache.set(key, JSON.stringify(body), revalidate, ["oxact:metadata", `path:${route.path}`]);
  }
  return text(200, body, [cacheControl], type);
}

// ---------------------------------------------------------------------------
// Proxy (`app/proxy.ts`)
// ---------------------------------------------------------------------------

/** O que o Rust recebe do proxy (JSON). */
export type ProxyDecision =
  | { action: "next"; headers: [string, string][]; requestHeaders: [string, string][] | null; cookies: unknown[] }
  | { action: "rewrite"; url: string; headers: [string, string][]; requestHeaders: [string, string][] | null; cookies: unknown[] }
  | { action: "redirect"; status: number; location: string; headers: [string, string][]; cookies: unknown[] }
  | { action: "respond"; status: number; headers: [string, string][]; cookies: unknown[]; body: string };

function pairs(headers: Headers | undefined, skip: string[] = []): [string, string][] {
  const out: [string, string][] = [];
  if (!headers) return out;
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower !== "set-cookie" && !skip.includes(lower)) out.push([lower, value]);
  }
  return out;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function runProxy(module: ProxyModule, input: HandlerInput): Promise<ProxyDecision> {
  const fn = module.proxy ?? module.default;
  if (typeof fn !== "function") throw new Error("app/proxy.ts: exporte uma função `proxy` (ou default)");
  const context = createRequestContext(input.headers, true);
  const headers = parseRawHeaders(input.headers ?? "");
  const url = absoluteUrl(input.url, headers);
  const request = new Request(url, { method: input.method ?? "GET", headers });
  const cookieHeader = headers.get("cookie") ?? "";
  const jar = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index > 0) jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  Object.defineProperties(request, {
    nextUrl: { value: new URL(url) },
    cookies: {
      value: {
        get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) as string } : undefined),
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        has: (name: string) => jar.has(name),
      },
    },
  });

  let result: unknown;
  try {
    result = await runWithRequest(context, () => fn(request));
  } catch (error) {
    const redirect = redirectTarget(error);
    if (!redirect) throw error;
    result = new Response(null, { status: redirect.status, headers: { location: redirect.url } });
  }
  const cookieList = (extra: ResponseCookie[]): unknown[] =>
    JSON.parse(serializeCookies([...context.setCookies, ...extra]) || "[]") as unknown[];
  if (result === undefined || result === null) {
    return { action: "next", headers: [], requestHeaders: null, cookies: cookieList([]) };
  }
  if (!(result instanceof Response)) throw new TypeError("app/proxy.ts: devolva um Response, ProxyResponse ou nada");

  const fromHeaders: ResponseCookie[] = [];
  for (const line of result.headers.getSetCookie()) {
    const cookie = parseSetCookie(line);
    if (cookie) fromHeaders.push(cookie);
  }
  const cookies = cookieList([...proxyCookies(result), ...fromHeaders]);
  const action = proxyAction(result);
  if (action) {
    const requestHeaders = action.requestHeaders ? pairs(action.requestHeaders) : null;
    const responseHeaders = pairs(result.headers);
    if (action.type === "next") return { action: "next", headers: responseHeaders, requestHeaders, cookies };
    return { action: "rewrite", url: action.url, headers: responseHeaders, requestHeaders, cookies };
  }
  const location = result.headers.get("location");
  if (result.status >= 300 && result.status < 400 && location) {
    result.body?.cancel().catch(() => {});
    return {
      action: "redirect",
      status: result.status,
      location,
      headers: pairs(result.headers, ["location"]),
      cookies,
    };
  }
  const bytes = new Uint8Array(await result.arrayBuffer());
  return { action: "respond", status: result.status, headers: pairs(result.headers), cookies, body: base64(bytes) };
}

// ---------------------------------------------------------------------------
// Manifest de rotas para o Rust
// ---------------------------------------------------------------------------

export interface RouteManifestEntry {
  segments: unknown;
  kind: "page" | "route" | "file";
  policies: unknown[];
  methods?: string[];
  bodyLimit?: number;
  rateLimit?: { max: number; perSeconds: number };
  csrf?: boolean;
  maxDuration?: number;
  websocket?: Record<string, unknown>;
}

export function routeManifest(table: RouteTable<ServerModule>): {
  routes: RouteManifestEntry[];
  proxy: { matcher: string[] } | null;
} {
  const routes = table.routes.map((route): RouteManifestEntry => {
    const kind = route.kind ?? "page";
    const policies: unknown[] = route.levels.map((level) => level.layout?.policy).filter(Boolean);
    const own = kind === "page" ? route.server?.policy : route.handler?.policy;
    if (own) policies.push(own);
    const entry: RouteManifestEntry = { segments: route.segments, kind, policies };
    if (kind === "route") {
      const handler = route.handler ?? {};
      entry.methods = allowedMethods(handler);
      if (typeof handler.bodyLimit === "number") entry.bodyLimit = handler.bodyLimit;
      if (handler.rateLimit) entry.rateLimit = handler.rateLimit;
      if (handler.csrf) entry.csrf = true;
      if (typeof handler.maxDuration === "number") entry.maxDuration = handler.maxDuration;
      const websocket = (handler as { WEBSOCKET?: WebSocketHandlers }).WEBSOCKET;
      if (websocket) entry.websocket = websocketManifest(websocket);
    } else if (kind === "file") {
      entry.methods = ["GET", "HEAD", "OPTIONS"];
    }
    return entry;
  });
  const matcher = table.proxy?.config?.matcher;
  return {
    routes,
    proxy: table.proxy ? { matcher: matcher === undefined ? [] : asList(matcher) } : null,
  };
}
