# Proxy (`app/proxy.ts`)

O antigo middleware do Next. Roda no isolate **antes do SSR e dos route
handlers**, só nos caminhos do `matcher`. Sem o arquivo, não custa nada.

```ts
// app/proxy.ts
import { ProxyResponse, type ProxyRequest } from "@oxact/server/proxy";

export const config = { matcher: ["/painel/:path*", "/sobre"] };

export function proxy(request: ProxyRequest) {
  if (!request.cookies.has("acesso")) return ProxyResponse.redirect(new URL("/entrar", request.url));
  return ProxyResponse.next({ headers: { "x-visto": "1" } });
}
```

| Resposta | Efeito |
|---|---|
| nada, ou `ProxyResponse.next({ headers, request: { headers } })` | segue para a rota; `headers` entram na resposta, `request.headers` troca o que `headers()` vê |
| `ProxyResponse.rewrite("/outra")` | renderiza outra rota do app sem mudar a URL |
| `ProxyResponse.redirect(url, status?)` (ou `redirect()`) | 307 (ou o status) |
| `ProxyResponse.json(dados)` ou qualquer `Response` | responde direto (até 1 MiB) |

`response.cookies.set(...)` e `cookies().set(...)` definem cookies (com as
mesmas regras dos route handlers). O `request` é um `Request` com `nextUrl`
e `cookies`. O cookie de sessão nunca chega ao proxy, e ele não o troca.

## Matcher

Os padrões são os mesmos da config: `/painel/:path*`, `/api/(.*)`,
`/post/:id(\\d+)`, ou `{ source, has, missing }`. Sem `matcher`, o proxy roda
em todos os caminhos.

O proxy roda depois dos `redirects` e dos `rewrites.beforeFiles` da config e
**depois dos arquivos estáticos** (`/assets/*` e `public/` não passam por ele,
diferente do Next). A navegação no cliente também passa pelo proxy: com ele, o
cliente pergunta ao servidor antes de cada navegação.
