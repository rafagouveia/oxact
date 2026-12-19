// `next/server` sobre `Request`/`Response`.
//
// - `NextResponse`: `next()`, `rewrite()`, `redirect()` e `json()`, e
//   `response.cookies`, que vira `Set-Cookie` (o Rust valida e completa). Serve
//   no proxy (`app/proxy.ts`) e nos route handlers.
// - `NextRequest`: um `Request` com `nextUrl` e `cookies`. O proxy já recebe
//   um assim; nos route handlers, importar este módulo põe os dois no
//   `Request.prototype` (calculados sob demanda, uma vez por requisição).
// - `after()`: o de `@oxact/server/after` (depois da resposta, no Rust).

export { connection } from "@oxact/server/headers";
import type { CookieOptions } from "@oxact/server/headers";

/** Mesmo símbolo que `@oxact/server/proxy` lê na resposta do proxy. */
const ACTION: unique symbol = Symbol.for("oxact.proxy.action");

export interface Cookie {
  name: string;
  value: string;
}

export interface ResponseCookie extends Cookie, CookieOptions {}

function serializeCookie(cookie: ResponseCookie): string {
  const parts = [`${cookie.name}=${encodeURIComponent(cookie.value)}`];
  parts.push(`Path=${cookie.path ?? "/"}`);
  if (cookie.domain) parts.push(`Domain=${cookie.domain}`);
  if (cookie.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(cookie.maxAge)}`);
  if (cookie.expires !== undefined) {
    const date = cookie.expires instanceof Date ? cookie.expires : new Date(cookie.expires);
    if (Number.isFinite(date.getTime())) parts.push(`Expires=${date.toUTCString()}`);
  }
  if (cookie.httpOnly) parts.push("HttpOnly");
  if (cookie.secure) parts.push("Secure");
  if (cookie.sameSite) parts.push(`SameSite=${cookie.sameSite === true ? "Strict" : String(cookie.sameSite)}`);
  if (cookie.partitioned) parts.push("Partitioned");
  if (cookie.priority) parts.push(`Priority=${cookie.priority}`);
  return parts.join("; ");
}

function parseCookieHeader(header: string | null): Map<string, string> {
  const jar = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    if (jar.has(name)) continue;
    let value = part.slice(index + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // Fica como veio.
    }
    jar.set(name, value);
  }
  return jar;
}

/** Cookies da requisição (`request.cookies`). */
export class RequestCookies {
  readonly #jar: Map<string, string>;
  constructor(headers: Headers) {
    this.#jar = parseCookieHeader(headers.get("cookie"));
  }
  get(name: string | Cookie): Cookie | undefined {
    const key = typeof name === "string" ? name : name.name;
    const value = this.#jar.get(key);
    return value === undefined ? undefined : { name: key, value };
  }
  getAll(name?: string | Cookie): Cookie[] {
    if (name !== undefined) {
      const one = this.get(name);
      return one ? [one] : [];
    }
    return [...this.#jar].map(([key, value]) => ({ name: key, value }));
  }
  has(name: string): boolean {
    return this.#jar.has(name);
  }
  /** Só muda a cópia local (o Next também não manda à rota sem `NextResponse.next({ request })`). */
  set(name: string | Cookie, value?: string): this {
    if (typeof name === "string") this.#jar.set(name, value ?? "");
    else this.#jar.set(name.name, name.value);
    return this;
  }
  delete(names: string | string[]): boolean | boolean[] {
    const list = Array.isArray(names) ? names : [names];
    const result = list.map((name) => this.#jar.delete(name));
    return Array.isArray(names) ? result : result[0];
  }
  clear(): this {
    this.#jar.clear();
    return this;
  }
  get size(): number {
    return this.#jar.size;
  }
  toString(): string {
    return [...this.#jar].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; ");
  }
  [Symbol.iterator](): IterableIterator<[string, Cookie]> {
    return [...this.#jar].map(([name, value]): [string, Cookie] => [name, { name, value }])[Symbol.iterator]();
  }
}

/** Cookies de resposta (`response.cookies`): cada mudança vira um `Set-Cookie`. */
export class ResponseCookies {
  readonly #headers: Headers;
  readonly #list = new Map<string, ResponseCookie>();
  constructor(headers: Headers) {
    this.#headers = headers;
  }
  set(name: string | ResponseCookie, value?: string, options?: CookieOptions): this {
    const cookie: ResponseCookie = typeof name === "string" ? { ...options, name, value: value ?? "" } : name;
    this.#list.set(cookie.name, cookie);
    this.#sync();
    return this;
  }
  delete(name: string | { name: string; path?: string; domain?: string }): this {
    const options = typeof name === "string" ? { name } : name;
    this.#list.set(options.name, { name: options.name, value: "", maxAge: 0, path: options.path, domain: options.domain });
    this.#sync();
    return this;
  }
  get(name: string | Cookie): ResponseCookie | undefined {
    return this.#list.get(typeof name === "string" ? name : name.name);
  }
  getAll(name?: string): ResponseCookie[] {
    const all = [...this.#list.values()];
    return name === undefined ? all : all.filter((cookie) => cookie.name === name);
  }
  has(name: string): boolean {
    return this.#list.has(name);
  }
  #sync() {
    this.#headers.delete("set-cookie");
    for (const cookie of this.#list.values()) this.#headers.append("set-cookie", serializeCookie(cookie));
  }
}

/** `request.nextUrl`: um `URL` com `clone()`. */
export class NextURL extends URL {
  /** Sem `basePath` no oxact. */
  basePath = "";
  clone(): NextURL {
    return new NextURL(this.href);
  }
}

const nextUrls = new WeakMap<Request, NextURL>();
const requestCookies = new WeakMap<Request, RequestCookies>();

function nextUrlOf(request: Request): NextURL {
  let url = nextUrls.get(request);
  if (!url) {
    url = new NextURL(request.url);
    nextUrls.set(request, url);
  }
  return url;
}

function cookiesOf(request: Request): RequestCookies {
  let jar = requestCookies.get(request);
  if (!jar) {
    jar = new RequestCookies(request.headers);
    requestCookies.set(request, jar);
  }
  return jar;
}

/** Um `Request` com `nextUrl` e `cookies`. */
export class NextRequest extends Request {
  get nextUrl(): NextURL {
    return nextUrlOf(this);
  }
  get cookies(): RequestCookies {
    return cookiesOf(this);
  }
}

// Route handlers recebem um `Request` comum: `request.nextUrl` e
// `request.cookies` passam a existir para quem importar este módulo.
for (const [key, get] of [
  ["nextUrl", function (this: Request) { return nextUrlOf(this); }],
  ["cookies", function (this: Request) { return cookiesOf(this); }],
] as const) {
  if (typeof Request !== "undefined" && !(key in Request.prototype)) {
    Object.defineProperty(Request.prototype, key, { get, configurable: true });
  }
}

export interface MiddlewareResponseInit extends ResponseInit {
  /** Troca os headers que a rota recebe. */
  request?: { headers?: HeadersInit };
}

type Action = { type: "next"; requestHeaders?: Headers } | { type: "rewrite"; url: string; requestHeaders?: Headers };

/** `Response` com os atalhos do Next. */
export class NextResponse<Body = unknown> extends Response {
  readonly cookies: ResponseCookies;
  declare [ACTION]?: Action;
  /** Só para tipar `NextResponse<T>` como no Next. */
  declare readonly __body?: Body;

  constructor(body?: BodyInit | null, init?: ResponseInit) {
    super(body, init);
    this.cookies = new ResponseCookies(this.headers);
  }

  static override json<T>(data: T, init?: ResponseInit): NextResponse<T> {
    const headers = new Headers(init?.headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new NextResponse<T>(JSON.stringify(data), { ...init, headers });
  }

  static override redirect(url: string | URL, init?: number | ResponseInit): NextResponse {
    const status = typeof init === "number" ? init : (init?.status ?? 307);
    const headers = new Headers(typeof init === "object" ? init.headers : undefined);
    headers.set("location", String(url));
    return new NextResponse(null, { ...(typeof init === "object" ? init : null), status, headers });
  }

  /** Segue para a rota (no proxy). */
  static next(init: MiddlewareResponseInit = {}): NextResponse {
    const response = new NextResponse(null, { headers: init.headers, status: init.status });
    response[ACTION] = { type: "next", requestHeaders: init.request?.headers ? new Headers(init.request.headers) : undefined };
    return response;
  }

  /** Renderiza outra rota do app sem mudar a URL (no proxy). Só destinos internos. */
  static rewrite(destination: string | URL, init: MiddlewareResponseInit = {}): NextResponse {
    const response = new NextResponse(null, { headers: init.headers, status: init.status });
    response[ACTION] = {
      type: "rewrite",
      url: String(destination),
      requestHeaders: init.request?.headers ? new Headers(init.request.headers) : undefined,
    };
    return response;
  }
}

export type NextMiddleware = (request: NextRequest) => Response | undefined | null | void | Promise<Response | undefined | null | void>;
export type NextProxy = NextMiddleware;
export interface MiddlewareConfig {
  matcher?: string | string[] | { source: string; has?: unknown[]; missing?: unknown[] }[];
}
export type ProxyConfig = MiddlewareConfig;

export { after } from "@oxact/server/after";

/** Não suportado: leia o header e use um parser. */
export function userAgent(): never {
  throw new Error('userAgent() não é suportado no oxact: leia (await headers()).get("user-agent") e use um parser (ex.: ua-parser-js)');
}
