# Route handlers (`route.ts`)

`route.ts` numa pasta de `app/` vira um endpoint HTTP com `Request` e
`Response` da Web, como no Next. Bom para APIs, webhooks, OAuth e SSE.

```ts
// app/api/eco/route.ts
import { cookies, headers } from "@oxact/server/headers";

export const rateLimit = { max: 30, perSeconds: 60 };

export async function GET(request: Request, { params }: { params: Promise<Record<string, string>> }) {
  const idioma = (await headers()).get("accept-language");
  (await cookies()).set("visitas", "1", { maxAge: 3600 });
  return Response.json({ q: new URL(request.url).searchParams.get("q"), idioma });
}

export async function POST(request: Request) {
  return Response.json(await request.json(), { status: 201 });
}
```

- Métodos: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` e `OPTIONS`. `HEAD`
  usa o `GET` se não existir; `OPTIONS` responde `204` com `Allow`.
- Método não exportado: **405 com `Allow`, no Rust**, sem rodar JS.
- `page.tsx` e `route.ts` na mesma pasta é erro de build.
- Os route handlers não entram no bundle do navegador; a navegação no cliente
  para eles vira uma navegação normal.
- Sem `cache-control`, a resposta sai com `no-store`.

## O que o Rust checa antes do JS

| Checagem | Padrão | Como mudar |
|---|---|---|
| Método | o que o `route.ts` exporta | — |
| `policy` do layout e do próprio `route.ts` | nenhuma | `export const policy = { type: "authenticated" }` → 401/403 |
| CSRF (mesma origem nos métodos que mudam estado) | desligado | `export const csrf = true` → 403 |
| Rate limit por IP | desligado | `export const rateLimit = { max, perSeconds }` → 429 com `Retry-After` |
| Corpo | 1 MiB | `export const bodyLimit = 5_000_000` → 413 |
| Tempo da resposta | 30 s | `export const maxDuration = 3600` (SSE; até 1 h) |

O IP do rate limit considera o `X-Forwarded-For` só de proxies em
`trustedProxies` (ver [configuração](configuracao.md)). Padrões globais de
corpo e rate limit ficam em `routeHandlers` no `oxact.config.ts`.

## Streaming e SSE

O corpo do `Response` é enviado conforme o stream escreve, com backpressure. Os
headers saem assim que o handler devolve o `Response`.

```ts
export const maxDuration = 600;

export function GET(request: Request) {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval>;
  const stream = new ReadableStream({
    start(controller) {
      timer = setInterval(() => controller.enqueue(encoder.encode(`data: ${Date.now()}\n\n`)), 1000);
    },
    cancel() {
      clearInterval(timer); // o cliente fechou a conexão
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
```

Quando o cliente desconecta, o stream é cancelado e `request.signal` aborta.

## Cookies e headers

- `cookies().set(nome, valor, opções)` e `cookies().delete(nome)`, ou um
  `Set-Cookie` no `Response`: os dois passam pelo Rust, que monta o header com
  `HttpOnly` e `SameSite=Lax` por padrão, `Secure` como na sessão, valida nome,
  valor e atributos e **recusa o cookie de sessão** (`rr_session`).
- O handler escolhe os headers da resposta (`content-type`, CORS, `etag`...);
  os do transporte (`content-length`, `transfer-encoding`, `connection`...)
  são do servidor.
- `redirect()`, `notFound()`, `forbidden()` e `unauthorized()` funcionam no
  handler (307, 404, 403, 401).

## WebSocket

O mesmo `route.ts` aceita WebSocket com `export const WEBSOCKET`: veja
[WebSocket](websocket.md).
