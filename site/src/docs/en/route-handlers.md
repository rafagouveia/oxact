---
titulo: HTTP APIs
descricao: HTTP endpoints in route.ts with the Web Request and Response, streaming and SSE, with method, body, rate limit and CSRF checked in Rust.
---

A `route.ts` in a folder of `app/` becomes an HTTP endpoint, as in Next. Use
it for APIs, webhooks, OAuth and Server-Sent Events.

## An endpoint

```ts app/api/eco/route.ts
import { cookies, headers } from "@oxact/server/headers";

export async function GET(request: Request) {
  const language = (await headers()).get("accept-language");
  return Response.json({ q: new URL(request.url).searchParams.get("q"), language });
}

export async function POST(request: Request) {
  const body = await request.json();
  (await cookies()).set("last", String(body.id), { maxAge: 3600 });
  return Response.json({ received: body }, { status: 201 });
}
```

```bash
$ curl -s localhost:3000/api/eco?q=hi
{"q":"hi","language":null}
```

- Each exported method (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`,
  `OPTIONS`) receives the `Request` and a context with `params` (a promise, as
  in Next 15+). It returns a `Response`.
- `HEAD` uses `GET` when it doesn't exist. `OPTIONS` without a handler responds
  with `204` and the `Allow` header.
- A method the file doesn't export responds with `405` and `Allow`, **in
  Rust**, without running JS.
- `page.tsx` and `route.ts` in the same folder is a build error.
- Route handlers aren't part of the browser bundle.
- Without `cache-control`, the response goes out with `no-store`.

## What Rust checks first

Nothing in `route.ts` runs until all of this passes:

| Check | Default | How to enable or change | Response |
|---|---|---|---|
| Method | what the file exports | — | `405` |
| Policy of the layout and of the file | none | `export const policy = { type: "authenticated" }` | `401`/`403` |
| CSRF: same origin on `POST`, `PUT`, `PATCH` and `DELETE` | off | `export const csrf = true` | `403` |
| Rate limit per IP | off | `export const rateLimit = { max: 30, perSeconds: 60 }` | `429` with `Retry-After` |
| Body size | 1 MiB | `export const bodyLimit = 5_000_000` | `413` |
| Response duration | 30 s | `export const maxDuration = 3600` (up to 1 h) | connection closed |

The rate limit IP only takes `X-Forwarded-For` from proxies listed in
`trustedProxies`, in [oxact.config.ts](configuracao#oxact-config-ts).
The defaults for every route handler live there too
(`routeHandlers: { bodyLimit, rateLimit }`).

## Streaming and SSE

The `Response` body goes out as the stream writes, with backpressure. Headers
go out as soon as the handler returns the `Response`, without waiting for the
first chunk:

```ts app/api/relogio/route.ts
export const maxDuration = 600;

export function GET() {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => controller.enqueue(encoder.encode(`data: ${Date.now()}\n\n`)), 1000);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
```

When the client closes the connection (or `maxDuration` runs out), the stream
is cancelled, `cancel()` runs and `request.signal` aborts.

## Cookies and headers

- `cookies().set(name, value, options)` and `cookies().delete(name)` set
  cookies. A `Set-Cookie` on the `Response` itself works too.
- Both go through Rust, which builds the header: `HttpOnly` and
  `SameSite=Lax` by default, `Secure` like the session cookies, name, value
  and attributes validated (no injecting `; Domain=`), and the session cookie
  (`rr_session`) refused.
- The handler picks the response headers: `content-type`, CORS, `etag`,
  `content-disposition`... The transport ones (`content-length`,
  `transfer-encoding`, `connection`) belong to the server.
- `headers()` returns the request headers without the session cookie.

## Signals

`redirect()`, `notFound()`, `forbidden()` and `unauthorized()` work inside the
handler and respond with `307`, `404`, `403` and `401`.

## WebSocket {#websocket}

A `route.ts` that exports `WEBSOCKET` accepts WebSocket connections on the same
URL. A plain `GET` still goes to the file's `GET`. Rust keeps the connections,
the topics and `ws.data`; JS only runs on events. Design decisions are in
`docs/adr/0016-websocket-cron-restart-e-sessao.md`.

```ts app/api/chat/route.ts
import { defineWebSocket, publish } from "@oxact/server/websocket";

export const policy = { type: "authenticated" } as const; // applies to the upgrade

export const WEBSOCKET = defineWebSocket<{ name: string }>({
  open(ws) {
    ws.data = { name: ws.session!.user }; // kept in Rust between events
    ws.subscribe("room");
  },
  message(ws, message) {
    // a string, or a Uint8Array for binary messages
    ws.publish("room", `${ws.data.name}: ${String(message)}`); // to the others
  },
  close(ws, code) {
    publish("room", `${ws.data.name} left (${code})`); // to everyone
  },
  error(ws, error) {
    ws.send(`error: ${(error as Error).message}`); // without error(), the connection closes with 1011
  },
});
```

In the browser:

```ts
const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat`);
```

### The `ws` object

| Member | What it does |
|---|---|
| `ws.id` | Connection id within the process |
| `ws.url`, `ws.params` | The upgrade URL and the route params |
| `ws.session` | The session when the connection opened |
| `ws.protocol` | The chosen subprotocol (`protocols`) |
| `ws.data` | Connection state: JSON up to 64 KiB, kept in Rust |
| `ws.send(data)` | `false` if the connection is closed or its outgoing queue overflowed |
| `ws.close(code?, reason?)` | Closes the connection |
| `ws.subscribe(topic)` / `ws.unsubscribe(topic)` | Joins or leaves a topic |
| `ws.publish(topic, data)` | Sends to the other subscribers of the topic |

Outside an event, `publish(topic, data)` and `subscribers(topic)`, from the
same module, work in any server code: a route handler, an action or a cron
task.

### Isolates

**Any isolate serves any connection.** So keep state in `ws.data` or in
topics, never in a module variable: an isolate can be recreated, and in dev the
module changes on every HMR.

A connection's messages reach JS **in order, one at a time**. Each event has a
deadline (`timeout`, 10 s by default); going past it closes the connection
with 1011.

### Security and limits (in Rust)

**Before the upgrade:**

- a valid handshake;
- the **origin**, which must be your own or one listed in `origins`, against
  cross-site WebSocket hijacking. Clients without `Origin` (not browsers) pass;
- the route's **policy** (401 or 403);
- the route's `rateLimit`, which applies to connections per IP (429);
- `maxConnectionsPerIp` (429) and `maxConnections` (503).

**After the upgrade:**

| Situation | Close |
|---|---|
| Message or frame larger than `maxPayload` | 1009 |
| More messages than `messageRateLimit` | 1008 |
| Session revoked or expired (checked on every message) | 1008 |
| Outgoing queue above `backpressureLimit` (slow client) | 1013 |
| Nothing from the client for `idleTimeout` (the server sends pings) | 1000 |
| The server shutting down (SIGTERM or `--handoff`) | 1001 |

| Option | Default |
|---|---|
| `maxPayload` | 64 KiB |
| `messageRateLimit` | 100 per second (`false` turns it off) |
| `idleTimeout` | 120 s |
| `timeout` | 10 s per event |
| `maxConnectionsPerIp` | 128 |
| `maxConnections` | 10,000 (per route, per process) |
| `backpressureLimit` | 1 MiB |
| `origins` | only your own origin (`"*"` allows any) |
| `protocols` | none |

### i18n and draft mode

A `route.ts` with `WEBSOCKET` inside `app/[lang]/` goes through the same
locale negotiation as pages, and through `app/proxy.ts` with the locale
already decided. One difference: where a page would get a `307` (for
example, `/pt/chat` when `pt` is the default), the upgrade goes straight to
the route, because WebSocket clients don't follow redirects. In `open`,
`getLocale()` and `draftMode().isEnabled` work as in a route handler.
Internal headers sent by a client (`x-oxact-locale`,
`x-oxact-draft`) are dropped first.

### Shutdown

On SIGTERM (or when a new instance takes over with `--handoff`), every
connection gets close 1001. The JS `close` handler runs, and the process waits
up to 5 s before exiting.

### Current limits

- **Topics cross replicas only with Redis.** With the [Redis cache](cache#across-replicas-and-restarts),
  `publish` also reaches connections on the other replicas (pub/sub). The
  number it returns and `subscribers()` count only this process's
  connections. Without Redis, topics work within the process.
- **Headers only on open.** `headers()` and `cookies()` work in `open`, with
  the upgrade request's headers. They don't work in messages.
