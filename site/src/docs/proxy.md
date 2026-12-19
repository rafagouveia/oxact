---
titulo: Proxy
descricao: app/proxy.ts, o antigo middleware do Next, roda antes do SSR e dos route handlers nos caminhos do matcher para redirecionar, reescrever, pôr headers e cookies ou responder direto.
---

`app/proxy.ts` roda no isolate **antes do SSR e dos route handlers**, só nos
caminhos do `matcher`. É o antigo `middleware.ts` do Next. Sem o arquivo, não
custa nada.

## Um proxy

```ts app/proxy.ts
import { ProxyResponse, type ProxyRequest } from "@oxact/server/proxy";

export const config = { matcher: ["/painel/:path*", "/sobre"] };

export function proxy(request: ProxyRequest) {
  if (request.nextUrl.pathname.startsWith("/painel") && !request.cookies.has("acesso")) {
    return ProxyResponse.redirect(new URL("/entrar", request.url));
  }
  return ProxyResponse.next({ headers: { "x-visto": "1" } });
}
```

A função pode se chamar `proxy` ou ser o `export default`.

## O que devolver

| Resposta | Efeito |
|---|---|
| nada | segue para a rota |
| `ProxyResponse.next({ headers })` | segue, e `headers` entram na resposta final |
| `ProxyResponse.next({ request: { headers } })` | segue com outros headers de requisição (o que `headers()` vê na página) |
| `ProxyResponse.rewrite("/outra")` | renderiza outra rota do app sem mudar a URL |
| `ProxyResponse.redirect(url, status?)` ou `redirect()` | `307` (ou o status) |
| `ProxyResponse.json(dados)` ou qualquer `Response` | responde direto, sem a rota (até 1 MiB) |

`response.cookies.set(...)`, `cookies().set(...)` e `Set-Cookie` definem
cookies, com as mesmas regras dos [route handlers](route-handlers#cookies-e-headers).
O `request` é um `Request` com `nextUrl` (um `URL`) e `cookies` (`get`,
`getAll`, `has`).

## Matcher

Os padrões são os da [config](configuracao#oxact-config-ts):
`/painel/:path*`, `/api/(.*)`, `/post/:id(\\d+)`. Também aceita
`{ source, has, missing }` para condicionar por header, cookie, query ou host.
Sem `matcher`, o proxy roda em todos os caminhos.

## Diferenças para o Next

- O proxy roda **depois dos arquivos estáticos**: `/assets/*` e `public/` não
  passam por ele. No Next, o middleware roda até para os estáticos, a menos que
  o `matcher` os exclua.
- `rewrite` só vale para dentro do app.
- A navegação no cliente também passa pelo proxy: com ele, o cliente pergunta
  ao servidor antes de cada troca de rota (redirect e resposta direta viram
  navegação de verdade).
- O cookie de sessão nunca chega ao proxy, e um `rr_session` que ele ponha nos
  headers de requisição é descartado.
