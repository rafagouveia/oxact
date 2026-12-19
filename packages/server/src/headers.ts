// `headers()`, `cookies()` e `connection()` no estilo de `next/headers`.
//
// Funcionam no loader (`page.server.ts`), em `generateMetadata`, na página e
// nos layouts (durante a renderização no servidor), nos route handlers e no
// proxy. Quem lê esses valores deixa a página dinâmica: ela sai do ISR.
//
// Sem `AsyncLocalStorage` por requisição (ADR-0011): no render, o valor vem
// de um contexto do React; no loader, nos route handlers e no proxy, de uma
// variável de contexto assíncrono do isolate, que segue os `await`.

import * as React from "react";
import type { PrerenderGate } from "@oxact/router/prerender";
import type { CacheScope } from "./use-cache.ts";

/** Cookie da requisição. */
export interface RequestCookie {
  name: string;
  value: string;
}

/** Opções de um cookie de resposta. O Rust valida e completa (`Secure`). */
export interface CookieOptions {
  path?: string;
  domain?: string;
  /** Segundos. `0` apaga. */
  maxAge?: number;
  expires?: Date | number | string;
  /** Padrão: `true` (o JS do navegador não lê o cookie). */
  httpOnly?: boolean;
  /** Padrão: o mesmo dos cookies de sessão (ligado em produção). */
  secure?: boolean;
  /** Padrão: `lax`. */
  sameSite?: "lax" | "strict" | "none" | boolean;
  partitioned?: boolean;
  priority?: "low" | "medium" | "high";
}

/** Cookie de resposta, como vai para o Rust. */
export interface ResponseCookie extends CookieOptions {
  name: string;
  value: string;
}

/** Contexto de uma requisição (criado pelo framework). */
export interface RequestContext {
  /** `nome\nvalor\n...`, já filtrado pelo Rust (sem o cookie de sessão). */
  rawHeaders: string;
  /** Cookies podem ser definidos (route handlers e proxy). */
  mutable: boolean;
  /** Alguém leu headers, cookies ou pediu `connection()`. */
  dynamic: boolean;
  headers?: Headers;
  cookies?: Map<string, string>;
  /** Cookies definidos nesta requisição, em ordem. */
  setCookies: ResponseCookie[];
  /**
   * Prerender do shell do PPR (ADR-0017): não há requisição. No render, quem
   * ler headers/cookies vira buraco; no loader e no metadata, é erro.
   */
  prerender?: PrerenderGate;
  /** Dentro de `"use cache"`: ler a requisição é erro (o resultado é compartilhado). */
  forbidden?: string;
  /** Dentro de `"use cache"`: o que `cacheLife`/`cacheTag` escrevem. */
  cache?: CacheScope;
}

export function createRequestContext(rawHeaders: string | undefined, mutable: boolean): RequestContext {
  return { rawHeaders: rawHeaders ?? "", mutable, dynamic: false, setCookies: [] };
}

/** Headers no formato que o Rust manda, como um `Headers` do fetch. */
export function parseRawHeaders(raw: string): Headers {
  const headers = new Headers();
  if (!raw) return headers;
  const parts = raw.split("\n");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    try {
      headers.append(parts[i], parts[i + 1]);
    } catch {
      // Nome ou valor que o Headers não aceita: fica de fora.
    }
  }
  return headers;
}

/**
 * No render: o contexto vem da árvore do React (uma por requisição). Em
 * Server Components (`react-server`, ADR-0014) não há contexto do React: vale
 * a variável assíncrona.
 */
const HAS_CONTEXT = typeof React.createContext === "function";
export const RequestContextReact = (HAS_CONTEXT ? React.createContext(null) : null) as React.Context<RequestContext | null>;

interface AsyncVariable<T> {
  enter(value: T): unknown;
  get(): T | undefined;
}

interface HostContext {
  asyncContext: { Variable: new <T>() => AsyncVariable<T>; restore(previous: unknown): void };
}

// Uma variável por isolate, não por cópia do módulo: no modo RSC os grafos
// `rsc` e `ssr` têm cada um a sua cópia deste arquivo (ADR-0014).
const SHARED = Symbol.for("oxact.requestVariable");
type Shared = { [SHARED]?: AsyncVariable<RequestContext> };
let variable: AsyncVariable<RequestContext> | undefined = (globalThis as Shared)[SHARED];
function host(): HostContext | undefined {
  return (globalThis as unknown as { __oxact_host?: HostContext }).__oxact_host;
}

/**
 * Roda `fn` com o contexto da requisição: o que `fn` chamar (inclusive depois
 * de `await`) enxerga `headers()` e `cookies()` desta requisição.
 */
export function runWithRequest<T>(context: RequestContext, fn: () => T): T {
  const bridge = host();
  if (!bridge) return fn();
  variable ??= (globalThis as Shared)[SHARED] ??= new bridge.asyncContext.Variable<RequestContext>();
  const previous = variable.enter(context);
  try {
    return fn();
  } finally {
    bridge.asyncContext.restore(previous);
  }
}

/**
 * Contexto sem requisição em que `fn` roda: ler headers, cookies ou
 * `connection()` lá dentro é erro (`what` entra na mensagem).
 */
export function runWithoutRequest<T>(what: string, fn: () => T): T {
  return runWithRequest({ ...createRequestContext("", false), forbidden: what }, fn);
}

/** O escopo da função `"use cache"` em execução, se houver. */
export function currentCacheScope(): CacheScope | undefined {
  variable ??= (globalThis as Shared)[SHARED];
  return variable?.get()?.cache;
}

/**
 * O contexto da requisição, sem efeito colateral: não suspende no prerender
 * do PPR, não lança dentro de `"use cache"` e não deixa a página dinâmica.
 * Para o que o próprio Rust garante (draft mode e locale).
 */
function peek(): RequestContext | null {
  variable ??= (globalThis as Shared)[SHARED];
  const fromAsync = variable?.get();
  if (fromAsync) return fromAsync;
  try {
    if (HAS_CONTEXT) return React.use(RequestContextReact);
  } catch {
    // Fora de uma renderização do React.
  }
  return null;
}

/**
 * Os headers que o Rust garante (draft mode e locale), no formato da ponte:
 * um cálculo de `"use cache"` herda só eles, nada do resto da requisição.
 */
export function trustedRawHeaders(): string {
  const context = peek();
  if (!context) return "";
  const out: string[] = [];
  for (const name of ["x-oxact-draft", "x-oxact-locale"]) {
    const value = rawHeader(context, name);
    if (value) out.push(name, value);
  }
  return out.join("\n");
}

function current(api: string): RequestContext {
  variable ??= (globalThis as Shared)[SHARED];
  const fromAsync = variable?.get();
  if (fromAsync) {
    if (fromAsync.forbidden) {
      throw new Error(`${api}() não pode ser lido dentro de ${fromAsync.forbidden}: o resultado é compartilhado entre requisições`);
    }
    if (fromAsync.prerender) {
      throw new Error(
        `${api}() no loader ou no metadata de uma rota com \`ppr\`: eles rodam no prerender do shell, sem requisição. ` +
          "Leia a requisição num componente dentro de <Suspense> ou <Dynamic> (ADR-0017)",
      );
    }
    return fromAsync;
  }
  let fromReact: RequestContext | null = null;
  try {
    if (HAS_CONTEXT) fromReact = React.use(RequestContextReact);
  } catch {
    // Fora de uma renderização do React.
  }
  if (fromReact) {
    // Prerender do shell: o trecho vira buraco (suspende para sempre).
    if (fromReact.prerender) {
      fromReact.prerender.reasons.add(`${api}()`);
      React.use(fromReact.prerender.hole);
    }
    return fromReact;
  }
  throw new Error(
    `${api}() só funciona no servidor, durante uma requisição (loader, página, layout, route handler ou proxy)`,
  );
}

/** Promise que já vem resolvida para o `use()` do React (sem suspender). */
function settled<T extends object>(value: T): Promise<T> & T {
  const promise = Promise.resolve(value) as Promise<T> & { status?: string; value?: T };
  promise.status = "fulfilled";
  promise.value = value;
  // Acesso direto (`headers().get(...)`), como no Next 15, além do `await`.
  return new Proxy(promise, {
    get(target, key) {
      if (key === "then" || key === "catch" || key === "finally" || key === "status" || key === "value") {
        const member = Reflect.get(target, key);
        return typeof member === "function" ? member.bind(target) : member;
      }
      const member = Reflect.get(value, key);
      return typeof member === "function" ? member.bind(value) : member;
    },
  }) as Promise<T> & T;
}

/** Headers da requisição (só leitura). `await headers()` ou `headers().get(...)`. */
export function headers(): Promise<ReadonlyHeaders> & ReadonlyHeaders {
  const context = current("headers");
  context.dynamic = true;
  context.headers ??= parseRawHeaders(context.rawHeaders);
  return settled(readonly(context.headers));
}

export type ReadonlyHeaders = Pick<Headers, "get" | "has" | "entries" | "keys" | "values" | "forEach" | "getSetCookie"> &
  Iterable<[string, string]>;

function readonly(headers: Headers): ReadonlyHeaders {
  return {
    get: (name) => headers.get(name),
    has: (name) => headers.has(name),
    entries: () => headers.entries(),
    keys: () => headers.keys(),
    values: () => headers.values(),
    forEach: (fn, self) => headers.forEach(fn, self),
    getSetCookie: () => [],
    [Symbol.iterator]: () => headers.entries(),
  };
}

function parseCookies(header: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name || map.has(name)) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // Fica como veio.
    }
    map.set(name, value);
  }
  return map;
}

export interface RequestCookies {
  get(name: string): RequestCookie | undefined;
  getAll(name?: string): RequestCookie[];
  has(name: string): boolean;
  readonly size: number;
  /** Só em route handlers e no proxy. */
  set(name: string, value: string, options?: CookieOptions): RequestCookies;
  set(cookie: ResponseCookie): RequestCookies;
  /** Só em route handlers e no proxy. */
  delete(name: string, options?: Pick<CookieOptions, "path" | "domain">): RequestCookies;
  toString(): string;
  [Symbol.iterator](): IterableIterator<[string, RequestCookie]>;
}

/** Cookies da requisição. Em route handlers e no proxy, também define cookies. */
export function cookies(): Promise<RequestCookies> & RequestCookies {
  const context = current("cookies");
  context.dynamic = true;
  if (!context.cookies) {
    context.headers ??= parseRawHeaders(context.rawHeaders);
    context.cookies = parseCookies(context.headers.get("cookie"));
  }
  return settled(cookieStore(context));
}

function cookieStore(context: RequestContext): RequestCookies {
  const jar = context.cookies as Map<string, string>;
  const entry = (name: string): RequestCookie | undefined => {
    const value = jar.get(name);
    return value === undefined ? undefined : { name, value };
  };
  const mutate = (api: string) => {
    if (!context.mutable) {
      throw new Error(`cookies().${api}() só funciona em route handlers e no proxy (e não durante a renderização)`);
    }
  };
  const store: RequestCookies = {
    get: (name) => entry(name),
    getAll: (name) =>
      name === undefined ? [...jar].map(([n, value]) => ({ name: n, value })) : entry(name) ? [entry(name)!] : [],
    has: (name) => jar.has(name),
    get size() {
      return jar.size;
    },
    set(nameOrCookie: string | ResponseCookie, value?: string, options?: CookieOptions) {
      mutate("set");
      const cookie: ResponseCookie =
        typeof nameOrCookie === "string" ? { ...options, name: nameOrCookie, value: value ?? "" } : nameOrCookie;
      context.setCookies.push(cookie);
      jar.set(cookie.name, cookie.value);
      return store;
    },
    delete(name, options) {
      mutate("delete");
      context.setCookies.push({ name, value: "", maxAge: 0, path: options?.path, domain: options?.domain });
      jar.delete(name);
      return store;
    },
    toString: () => [...jar].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; "),
    [Symbol.iterator]: () => [...jar].map(([name, value]): [string, RequestCookie] => [name, { name, value }])[Symbol.iterator](),
  };
  return store;
}

/**
 * Marca o ponto a partir do qual a resposta depende da requisição: a página
 * fica dinâmica (fora do ISR), mesmo sem ler headers nem cookies.
 */
export function connection(): Promise<void> {
  current("connection").dynamic = true;
  const promise = Promise.resolve() as Promise<void> & { status?: string; value?: undefined };
  promise.status = "fulfilled";
  return promise;
}

/** Converte os `Set-Cookie` de um `Response` em cookies controlados pelo Rust. */
export function parseSetCookie(line: string): ResponseCookie | null {
  const [pair, ...attributes] = line.split(";");
  const index = pair.indexOf("=");
  if (index <= 0) return null;
  const cookie: ResponseCookie = { name: pair.slice(0, index).trim(), value: pair.slice(index + 1).trim() };
  try {
    cookie.value = decodeURIComponent(cookie.value);
  } catch {
    // Fica como veio.
  }
  cookie.httpOnly = false;
  for (const attribute of attributes) {
    const [rawKey, ...rest] = attribute.split("=");
    const key = rawKey.trim().toLowerCase();
    const value = rest.join("=").trim();
    if (key === "path") cookie.path = value;
    else if (key === "domain") cookie.domain = value;
    else if (key === "max-age") cookie.maxAge = Number(value);
    else if (key === "expires") cookie.expires = value;
    else if (key === "httponly") cookie.httpOnly = true;
    else if (key === "secure") cookie.secure = true;
    else if (key === "samesite") cookie.sameSite = value.toLowerCase() as "lax" | "strict" | "none";
    else if (key === "partitioned") cookie.partitioned = true;
    else if (key === "priority") cookie.priority = value.toLowerCase() as "low" | "medium" | "high";
  }
  return cookie;
}

/** Cookies no formato que a ponte manda ao Rust (datas em segundos Unix). */
export function serializeCookies(list: ResponseCookie[]): string {
  if (list.length === 0) return "";
  return JSON.stringify(
    list.map((cookie) => {
      let expires: number | undefined;
      if (cookie.expires !== undefined) {
        const date = cookie.expires instanceof Date ? cookie.expires : new Date(cookie.expires);
        const time = date.getTime();
        if (Number.isFinite(time)) expires = Math.floor(time / 1000);
      }
      return {
        name: String(cookie.name),
        value: String(cookie.value),
        path: cookie.path,
        domain: cookie.domain,
        maxAge: cookie.maxAge,
        expires,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: cookie.sameSite === true ? "strict" : cookie.sameSite === false ? undefined : cookie.sameSite,
        partitioned: cookie.partitioned,
        priority: cookie.priority,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// Draft mode e locale (Fase 15). Os dois vêm do Rust, num header que ele
// mesmo põe (o do cliente com o mesmo nome é descartado): `x-oxact-draft`
// só existe com o cookie de preview assinado e válido, e `x-oxact-locale`
// é o locale do prefixo da URL.
// ---------------------------------------------------------------------------

/** Cookie do draft mode. O valor é assinado pelo Rust: o JS só pede ligar ou desligar. */
export const DRAFT_COOKIE = "rr_draft";

function rawHeader(context: RequestContext, name: string): string | null {
  context.headers ??= parseRawHeaders(context.rawHeaders);
  return context.headers.get(name);
}

export interface DraftMode {
  /** A requisição veio com o cookie de preview válido. */
  readonly isEnabled: boolean;
  /** Liga o preview (route handler ou proxy): o Rust assina o cookie. */
  enable(): void;
  /** Desliga o preview (apaga o cookie). */
  disable(): void;
}

/**
 * Draft mode (preview de CMS), como o `draftMode()` do Next. Com ele ligado,
 * a página sai sempre renderizada na hora: o Rust ignora o ISR, o SSG e o
 * cache de fragmentos, e a resposta vai com `Cache-Control: private, no-store`.
 * Ler `isEnabled` não deixa a página dinâmica (a versão pública continua no
 * cache; quem está em preview nunca a recebe nem a grava).
 */
export function draftMode(): Promise<DraftMode> & DraftMode {
  // O draft mode vem do Rust e não é dado do usuário: lê-lo no prerender do
  // PPR (sempre `false`: em preview o PPR não atende) ou em `"use cache"` não
  // vira buraco nem erro.
  const context = peek() ?? current("draftMode");
  const mode: DraftMode = {
    get isEnabled() {
      return rawHeader(context, "x-oxact-draft") === "1";
    },
    enable() {
      if (!context.mutable) throw new Error("draftMode().enable() só funciona em route handlers e no proxy");
      context.setCookies.push({ name: DRAFT_COOKIE, value: "1", path: "/", httpOnly: true, sameSite: "lax" });
    },
    disable() {
      if (!context.mutable) throw new Error("draftMode().disable() só funciona em route handlers e no proxy");
      context.setCookies.push({ name: DRAFT_COOKIE, value: "", path: "/", maxAge: 0 });
    },
  };
  return settled(mode);
}

/** `true` dentro de uma requisição em draft mode; `false` fora de uma requisição. */
export function isDraftRequest(): boolean {
  // Sem `current`: no prerender do PPR ele suspenderia (e o React não aceita
  // que a suspensão seja capturada), e em `"use cache"` lançaria.
  const context = peek();
  return context ? rawHeader(context, "x-oxact-draft") === "1" : false;
}

/**
 * i18n: o locale da requisição (o prefixo da URL, já negociado pelo Rust).
 * Funciona no loader, em `generateMetadata`, em Server Components, nos route
 * handlers e no proxy. Não deixa a página dinâmica: o locale faz parte da URL
 * (cada locale é outra entrada do ISR). Fora de `[lang]`, o locale padrão;
 * sem i18n, `""`.
 */
export function getLocale(): string {
  const config = (globalThis as { __OXACT_I18N__?: { defaultLocale: string } | null }).__OXACT_I18N__;
  // O locale é da URL (o shell do PPR tem um por locale): não vira buraco.
  const fromRust = rawHeader(peek() ?? current("getLocale"), "x-oxact-locale");
  return fromRust || config?.defaultLocale || "";
}
