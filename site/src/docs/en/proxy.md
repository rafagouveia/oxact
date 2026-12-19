---
titulo: Proxy
descricao: app/proxy.ts, Next's former middleware, runs before SSR and route handlers on the matcher's paths to redirect, rewrite, set headers and cookies or respond directly.
---

`app/proxy.ts` runs in the isolate **before SSR and route handlers**, only on
the `matcher` paths. It is Next's former `middleware.ts`. Without the file, it
costs nothing.

## A proxy

```ts app/proxy.ts
import { ProxyResponse, type ProxyRequest } from "@oxact/server/proxy";

export const config = { matcher: ["/painel/:path*", "/sobre"] };

export function proxy(request: ProxyRequest) {
  if (request.nextUrl.pathname.startsWith("/painel") && !request.cookies.has("access")) {
    return ProxyResponse.redirect(new URL("/entrar", request.url));
  }
  return ProxyResponse.next({ headers: { "x-seen": "1" } });
}
```

The function can be called `proxy` or be the `export default`.

## What to return

| Response | Effect |
|---|---|
| nothing | goes on to the route |
| `ProxyResponse.next({ headers })` | goes on, and `headers` are added to the final response |
| `ProxyResponse.next({ request: { headers } })` | goes on with other request headers (what `headers()` sees in the page) |
| `ProxyResponse.rewrite("/other")` | renders another route of the app without changing the URL |
| `ProxyResponse.redirect(url, status?)` or `redirect()` | `307` (or the status) |
| `ProxyResponse.json(data)` or any `Response` | responds directly, without the route (up to 1 MiB) |

`response.cookies.set(...)`, `cookies().set(...)` and `Set-Cookie` set
cookies, with the same rules as [route handlers](route-handlers#cookies-and-headers).
The `request` is a `Request` with `nextUrl` (a `URL`) and `cookies` (`get`,
`getAll`, `has`).

## Matcher

The patterns are the ones from the [config](configuracao#oxact-config-ts):
`/painel/:path*`, `/api/(.*)`, `/post/:id(\\d+)`. It also takes
`{ source, has, missing }` to filter by header, cookie, query or host. Without
a `matcher`, the proxy runs on every path.

## Differences from Next

- The proxy runs **after static files**: `/assets/*` and `public/` don't go
  through it. In Next, middleware runs even for static files unless the
  `matcher` excludes them.
- `rewrite` only works inside the app.
- Client-side navigation goes through the proxy too: with it, the client asks
  the server before each route change (a redirect or a direct response becomes
  a real navigation).
- The session cookie never reaches the proxy, and an `rr_session` it puts in
  the request headers is dropped.
