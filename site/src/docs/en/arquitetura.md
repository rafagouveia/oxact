---
titulo: Under the hood
descricao: One Rust process with V8 isolates, a snapshot, HTTP on the isolate's thread, and what lives on each side.
---

This page walks through the path a request takes inside Oxact and explains why it is fast. You don't need any of this to write an app, but it helps you decide where to spend your time and how to read the numbers in the [performance guide](desempenho).

## One process, many isolates

The server is a single Rust binary. It embeds V8 (through `deno_core`) and creates **one isolate per thread**: each isolate has its own heap, its own event loop and its own copy of the app. By default there is one isolate per available core (`OXACT_WORKERS` changes that).

```text
┌─────────────────────── 1 process (Rust binary) ─────────────────────────┐
│                                                                         │
│   thread 1                  thread 2                  thread N          │
│   ┌───────────────────┐     ┌───────────────────┐                       │
│   │ HTTP (hyper)      │     │ HTTP (hyper)      │        …              │
│   │  ├─ static        │     │  ├─ static        │                       │
│   │  ├─ ISR HIT       │     │  ├─ ISR HIT       │   (served by Rust,    │
│   │  └─ SSR           │     │  └─ SSR           │    never touch V8)    │
│   │      ▼            │     │      ▼            │                       │
│   │  V8 isolate       │     │  V8 isolate       │                       │
│   │  React · loader   │     │  React · loader   │                       │
│   │  · action         │     │  · action         │                       │
│   └─────────┬─────────┘     └─────────┬─────────┘                       │
│             │ ops                     │ ops                             │
│             ▼                         ▼                                 │
│   ┌──────────────────────── shared (Rust) ───────────────────────────┐  │
│   │ cache (moka) · database pool (sqlx) · fetch with allowlist       │  │
│   │ Argon2 · session · CSRF · rate limit · JSON Schema               │  │
│   └──────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

Each request goes to the isolate of the thread that received it. If that isolate has more than 2 renders in flight above the least busy isolate, the request is handed to another one.

## HTTP on the isolate's thread

On Linux, each isolate thread opens its own socket with `SO_REUSEPORT`, and the kernel spreads connections across them. The request is read, rendered and answered on the same thread, with no context switch. On one core, the same render done from another thread took 47 µs instead of 24 µs (ADR-0012).

- GET and HEAD for pages and files go straight from hyper to SSR or to the in-memory files.
- Actions and `/_oxact/data` go through the axum router.
- A page with no pending Suspense is sent as a single body, with `Content-Length`. Everything else is streamed.
- Request headers have 30 s to arrive.

`--http shared` (or `OXACT_HTTP=shared`) switches back to a separate HTTP server. Outside Linux, with more than one isolate, that is the mode in use. There is no plaintext HTTP/2: in production, TLS and HTTP/2 live in the proxy.

## Snapshot: startup in milliseconds

During `npm run build`, a subprocess evaluates the server bundle (React and the whole app) and writes the V8 state to `dist/server/snapshot.bin`. In production, every isolate starts from that snapshot instead of interpreting the JavaScript again.

- Starting 4 isolates from the snapshot takes 12 ms (README).
- From launch to first response: 72 to 90 ms in the benchmark; Next.js took 477 to 655 ms.

That's why module-level code cannot touch the database, the cache or the network: it runs at build time, where none of those exist. `Intl` objects created at that point are lazy and are only built on first use. Without `snapshot.bin`, the server evaluates the bundle at startup.

## SSR with React's string build

Oxact uses `renderToPipeableStream` from `react-dom/server.bun`, React's official build that writes strings instead of bytes. On every `flush`, the text goes to Rust in a single call, already in UTF-8 (ADR-0011).

What this removes from the hot path:

- converting every tag to a `Uint8Array` in JS, which was about 26% of the JS time on the light page;
- 0 ms timers, which made every React pass wait for the next millisecond;
- one promise per request to detect disconnects: Rust checks every 50 ms whether the client has gone away and aborts the render.

The build applies two small patches to React's file and fails if it starts using some other Node API.

## What lives in Rust and what lives in JS

| Rust | JavaScript (in V8) |
|---|---|
| HTTP and compression (brotli/gzip) | React rendering (SSR) |
| Static files in memory, precompressed | Router, layouts, `notFound`/`redirect` |
| ISR: stores, serves and regenerates pages | Loaders (`page.server.ts`) |
| CSRF, signed session, policy, rate limit, JSON Schema | Action code and Zod (transforms, refinements) |
| Password hashing (Argon2id) | Application components and hooks |
| Database pool (Postgres, SQLite, MySQL), with TLS and credentials | Drizzle and Kysely, which only build SQL |
| Shared cache (moka), `fetch` with allowlist | |
| CPU and memory watchdog | |

JS can only reach what Rust exposes. Application code doesn't see `Deno`, the file system or processes. Headers set from JS go through an allowlist (`cache-control`, `content-language`, `link`, `location`, `vary`, `x-robots-tag`), and cookies only go out through the session.

## Per-isolate limits

| Limit | Default | What happens |
|---|---|---|
| V8 heap | 512 MiB | Near the limit, JS is interrupted. |
| Synchronous JS without yielding | 5 s | The watchdog interrupts JS (an infinite loop, for example). |
| Time for one render, from start to last byte | 30 s | The render is aborted. |
| Concurrent renders per isolate | 64 | The rest wait. |

When an isolate is interrupted for CPU or memory, the renders in progress on it fail with 500, and it is recreated on the same thread from the snapshot. The other threads keep serving. These values are fixed for now.

Because HTTP runs on the isolate's thread, long synchronous JS also delays accepting connections on that thread until the watchdog steps in. Keep renders short (see the [performance guide](desempenho)).

## Dev and production

| | `npm run dev` | Production (`npm run build` + `start` or binary) |
|---|---|---|
| Server code | Modules come from Vite, one by one, through a `ModuleRunner` inside the isolate | Minified bundle, restored from the snapshot |
| A file changed | Only the changed module and its importers are re-evaluated; Fast Refresh in the browser | New build |
| ISR | Off: every page is rendered | On (`x-oxact-cache`) |
| `<Cached>` | Always renders, stores nothing | Stores the HTML in the cache |
| `hydrate = false` | Ignored (HMR keeps working) | The page ships without JS |
| Actions manifest | Read on every call | Read once at startup |
| Session cookie | Without `Secure` | With `Secure` (turn off with `--insecure-cookies`) |
| Client files | Served by Vite | In memory, precompressed |

Always test performance on a production build: in dev, the cache and the snapshot are off on purpose.
