// `app/proxy.ts` (o antigo middleware do Next): roda no isolate antes do SSR e
// dos route handlers, só nos caminhos do `matcher`.
//
//   import { ProxyResponse, type ProxyRequest } from "@oxact/server/proxy";
//   export function proxy(request: ProxyRequest) {
//     if (!request.cookies.has("sessao")) return ProxyResponse.redirect(new URL("/entrar", request.url));
//     return ProxyResponse.next({ headers: { "x-visto": "1" } });
//   }
//   export const config = { matcher: ["/painel/:path*"] };

import type { CookieOptions, RequestCookie, ResponseCookie } from "./headers";

/** Cookies de resposta definidos pelo proxy. */
export class ResponseCookies {
  readonly list: ResponseCookie[] = [];

  set(name: string, value: string, options?: CookieOptions): this;
  set(cookie: ResponseCookie): this;
  set(nameOrCookie: string | ResponseCookie, value?: string, options?: CookieOptions): this {
    this.list.push(
      typeof nameOrCookie === "string" ? { ...options, name: nameOrCookie, value: value ?? "" } : nameOrCookie,
    );
    return this;
  }

  delete(name: string, options?: Pick<CookieOptions, "path" | "domain">): this {
    this.list.push({ name, value: "", maxAge: 0, path: options?.path, domain: options?.domain });
    return this;
  }

  get(name: string): ResponseCookie | undefined {
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i].name === name) return this.list[i];
    return undefined;
  }

  getAll(): ResponseCookie[] {
    return [...this.list];
  }
}

const ACTION = Symbol.for("oxact.proxy.action");

type Action =
  | { type: "next"; requestHeaders?: Headers }
  | { type: "rewrite"; url: string; requestHeaders?: Headers };

export interface NextInit {
  /** Headers acrescentados à resposta final. */
  headers?: HeadersInit;
  /** Troca os headers que a página e os route handlers recebem. */
  request?: { headers?: HeadersInit };
}

/** `Response` com os atalhos do proxy (`next`, `rewrite`, `redirect`, `json`). */
export class ProxyResponse extends Response {
  readonly cookies = new ResponseCookies();
  [ACTION]?: Action;

  /** Segue para a rota, opcionalmente com headers na resposta ou na requisição. */
  static next(init: NextInit = {}): ProxyResponse {
    const response = new ProxyResponse(null, { headers: init.headers });
    response[ACTION] = {
      type: "next",
      requestHeaders: init.request?.headers ? new Headers(init.request.headers) : undefined,
    };
    return response;
  }

  /** Renderiza outra URL do app sem mudar a do navegador. */
  static rewrite(destination: string | URL, init: NextInit = {}): ProxyResponse {
    const response = new ProxyResponse(null, { headers: init.headers });
    response[ACTION] = {
      type: "rewrite",
      url: String(destination),
      requestHeaders: init.request?.headers ? new Headers(init.request.headers) : undefined,
    };
    return response;
  }

  static override redirect(url: string | URL, status: number = 307): ProxyResponse {
    return new ProxyResponse(null, { status, headers: { location: String(url) } });
  }

  static override json(data: unknown, init?: ResponseInit): ProxyResponse {
    const headers = new Headers(init?.headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new ProxyResponse(JSON.stringify(data), { ...init, headers });
  }
}

/** Atalhos soltos, como `NextResponse.next()`. */
export const next = (init?: NextInit) => ProxyResponse.next(init);
export const rewrite = (destination: string | URL, init?: NextInit) => ProxyResponse.rewrite(destination, init);

/** Requisição que o proxy recebe: um `Request` com `nextUrl` e `cookies`. */
export interface ProxyRequest extends Request {
  readonly nextUrl: URL;
  readonly cookies: {
    get(name: string): RequestCookie | undefined;
    getAll(): RequestCookie[];
    has(name: string): boolean;
  };
}

export interface ProxyConfig {
  /** Padrões no estilo do Next: `/painel/:path*`, `/api/(.*)`. Sem matcher: todos os caminhos. */
  matcher?: string | string[];
}

/** Lê a ação interna de um `ProxyResponse` (uso do framework). */
export function proxyAction(response: Response): Action | undefined {
  return (response as ProxyResponse)[ACTION];
}

/** Cookies definidos num `ProxyResponse` (uso do framework). */
export function proxyCookies(response: Response): ResponseCookie[] {
  return response instanceof ProxyResponse ? response.cookies.list : [];
}
