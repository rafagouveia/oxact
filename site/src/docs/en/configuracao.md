---
titulo: Configuration
descricao: oxact.config.ts (redirects, rewrites, headers, trusted proxies), the server environment variables and flags, with their defaults, and the limits of each isolate.
---

This page lists everything you can configure on the server: port, isolates, session secret, database, network and logs. Every option of `npm start` (and of the app's executable) accepts either the flag or the environment variable; the flag wins.

## Build your `.env`

Filter the variables and check the ones you want to put together a `.env`.

<div data-widget="config"></div>

Oxact doesn't read `.env` files on its own. Load the file through the environment: `EnvironmentFile=` in systemd, `env_file` in Docker Compose, or `set -a; . ./.env; set +a` in the shell.

## Variables and flags

| Variable | Flag | Default | Purpose |
|---|---|---|---|
| `PORT` | `--port` | `3000` | HTTP port. |
| `HOST` | `--host` | `127.0.0.1` | Network interface. Use `0.0.0.0` (or `::`) in a container. |
| `OXACT_WORKERS` | `--workers` | available cores | Number of V8 isolates. Each one serves requests in parallel. |
| `OXACT_SECRET` | `--secret` | random key | Session secret, 32 characters or more. Without it, sessions don't survive a restart and aren't valid across replicas. |
| `DATABASE_URL` | `--database-url` | none | Database: `sqlite:arquivo.db`, `postgres://…` or `mysql://…`. |
| `OXACT_ALLOW_NET` | `--allow-net` | no hosts | Hosts the server's `fetch` may reach, comma-separated. `*` allows all. |
| — | `--insecure-cookies` | off | Session cookie without `Secure`, for HTTP without TLS (local network). |
| `OXACT_HTTP` | `--http` | `auto` | Where HTTP runs: `auto`, `isolates` or `shared`. See below. |
| `OXACT_TRUSTED_PROXIES` | `--trusted-proxies` | none | Proxies (IP or CIDR, comma-separated) whose `X-Forwarded-For` counts for the client IP. See [Security](seguranca#client-ip-behind-a-proxy). |
| `OXACT_RATE_LIMIT` | `--rate-limit` | off | Per-IP rate limit on every route except static files, like `300/60`. |
| `OXACT_COMPRESSION` | `--compression` | `on` | `off` turns off compression of rendered HTML. See [Deploy](deploy#compression). |
| `OXACT_COMPRESSION_MIN_BYTES` | `--compression-min-bytes` | `1024` | Complete responses smaller than this go out uncompressed. |
| `OXACT_CSP` | `--csp` | `strict` | Content-Security-Policy with a nonce: `strict`, `report-only` or `off`. |
| `OXACT_CSP_POLICY` | `--csp-policy` | default policy | Your own policy; `{nonce}` becomes the response's nonce. |
| `OXACT_FRAME_OPTIONS` | `--frame-options` | `sameorigin` | Who can put pages in an iframe: `sameorigin`, `deny` or `off`. |
| `OXACT_HSTS` | `--hsts` | off | Sends `Strict-Transport-Security` with this `max-age` in seconds. |
| `OXACT_ACCESS_LOG` | `--access-log` | `off` | `json`: one line per request on standard output. See [Observability](observabilidade#access-log). |
| `OXACT_CACHE_STORE` | `--cache-store` | `memory` | Shared cache: `memory`, `redis` or `disk`. See [Cache](cache#across-replicas-and-restarts). |
| `REDIS_URL` | `--redis-url` | none | Redis for the cache (`redis://`, `rediss://`). On its own, it turns on `redis`. |
| `OXACT_CACHE_DIR` | `--cache-dir` | none | Folder for the disk cache (persistent ISR). On its own, it turns on `disk`. |
| `OXACT_CACHE_MAX_MEMORY` | `--cache-max-memory` | 256 MiB | Memory cache limit, in bytes. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | none | Turns on OpenTelemetry. See [Observability](observabilidade). |
| `OXACT_JS_RUNTIME` | — | `node`, otherwise `bun` | Path to the executable that runs Vite in `dev` and `build`. |
| `OXACT_V8_FLAGS` | — | none | Extra V8 flags, space-separated (e.g. `--trace-gc`). For diagnostics. |
| `RUST_LOG` | — | `info` | Log level and filter (e.g. `warn`, `oxact_server=debug`). |
| `TOKIO_WORKER_THREADS` | — | half the isolates, at least 2 | Threads for the I/O runtime (database and, in `shared` mode, HTTP). |

Example with flags:

```bash
$ oxact start --port 8080 --workers 4 --allow-net api.stripe.com,api.resend.com
```

The same with variables:

```bash
$ env PORT=8080 OXACT_WORKERS=4 OXACT_ALLOW_NET=api.stripe.com,api.resend.com oxact start
```

:::nota In `npm run dev`
`dev` only reads `OXACT_SECRET`, `DATABASE_URL`, `OXACT_ALLOW_NET` and `OXACT_JS_RUNTIME`. Port and host come from the `--port` and `--host` flags (not from `PORT`/`HOST`). In dev there is always a single isolate, cookies go out without `Secure`, there is no ISR, and the CSP and compression are off. See [CLI](cli).
:::

### `OXACT_SECRET`

The key that signs the session cookie. Generate it once and keep it as a secret:

```bash
$ openssl rand -base64 48
```

With fewer than 32 characters the server won't start (`OXACT_SECRET: o segredo precisa de pelo menos 32 caracteres`, "the secret needs at least 32 characters"). Changing the secret invalidates every open session.

### `DATABASE_URL`

| Database | Format |
|---|---|
| SQLite | `sqlite:app.db` (relative to the process's folder) or `sqlite:/data/app.db` |
| Postgres | `postgres://usuario:senha@host:5432/banco` (also `postgresql://`) |
| MySQL / MariaDB | `mysql://usuario:senha@host:3306/banco` (also `mariadb://`) |

SQLite is created if it doesn't exist, in WAL mode and with foreign keys on. Without `DATABASE_URL`, the app starts normally and any use of `db` fails with `banco não configurado: defina DATABASE_URL (postgres://, sqlite: ou mysql://)` ("database not configured").

### `OXACT_ALLOW_NET`

An empty list denies every server-side `fetch`. Each item is a host, with an optional port:

```bash
$ env OXACT_ALLOW_NET=api.stripe.com,api.openai.com,localhost:8080 oxact start
```

`*` allows any host. Prefer the list: it limits the damage of a compromised dependency or a user-controlled URL. The allowlist only applies to server code; the browser doesn't go through it.

### `OXACT_HTTP`

| Value | Behavior |
|---|---|
| `auto` | Each isolate accepts its own connections on its own thread. With more than one isolate, Linux spreads connections across them (`SO_REUSEPORT`). Outside Linux, with more than one isolate, it falls back to `shared`. |
| `isolates` | Currently the same as `auto`, including the fallback to `shared` outside Linux. |
| `shared` | A separate HTTP server (tokio threads) hands requests to the isolates. |

The default is the fastest in the project's benchmarks. Use `shared` to compare, or if something depends on a single entry point.

### `TOKIO_WORKER_THREADS`

Without the variable, the server uses half the number of isolates, at least 2 and at most the number of CPUs. You rarely need to change it.

## Per-isolate limits

Fixed values, the same in dev and production. There is no variable to change them.

| Limit | Value | What happens when exceeded |
|---|---|---|
| V8 heap | 512 MiB per isolate | JS is interrupted and the isolate is recreated. |
| Synchronous JS without yielding | 5 s | JS is interrupted and the isolate is recreated. |
| One render, from start to last byte | 30 s | The render is canceled (`tempo da renderização esgotado`, "render timed out"). |
| Interleaved renders on the same isolate | 64 | The rest wait. |

When an isolate is interrupted, every request in progress on it gets an error and the isolate starts again from the snapshot. See [Debugging and diagnostics](depuracao).

## Other limits

| Limit | Value |
|---|---|
| Server action body | 1 MiB (above that, `413`) |
| Route handler body | 1 MiB (`bodyLimit`; above that, `413`) |
| Route handler duration | 30 s (`maxDuration`, up to 1 h) |
| Default action rate limit | 60 calls per minute, per IP |
| Session lifetime | 7 days |
| Session cookie size | ~3.8 KB (above that, the action responds `500`) |
| In-memory cache (data, ISR, `<Cached>`) | 256 MiB per process |
| Page stored by ISR | up to 5 MiB |
| Time for the client to send the headers | 30 s |
| Database connections | `2 × isolates + 2` |

## Variables in app code

Server code runs without Node APIs: there is no `process.env` at run time. The variables on this page configure the framework; they don't reach JS. `process.env.NODE_ENV` is replaced with `"production"` at build time.

## `oxact.config.ts`

App rules live in a `oxact.config.ts` at the root. The Vite plugin
evaluates it in Node, in the build and in dev, and writes the result to
`dist/server/oxact.json` (the executable carries it inside). Rust applies
the rules **without running JS**.

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  redirects: [{ source: "/blog/:slug*", destination: "/docs/:slug*", permanent: true }],
  rewrites: [{ source: "/help", destination: "/sobre" }],
  headers: [{ source: "/api/(.*)", headers: [{ key: "x-api", value: "1" }] }],
  trustedProxies: ["10.0.0.0/8"],
  routeHandlers: { rateLimit: { max: 120, perSeconds: 60 } },
});
```

| Field | What it does |
|---|---|
| `redirects` | `source` → `destination`: `308` with `permanent: true`, otherwise `307`, or the `statusCode`. The query string goes along. |
| `rewrites` | Renders another route of the app without changing the URL. A list means `afterFiles`; or `{ beforeFiles, afterFiles, fallback }`. Internal destinations only. |
| `headers` | Headers on every matching response: pages, files and route handlers. |
| `trailingSlash` | `false`: `/a/` → `/a` (`308`); `true`: `/a` → `/a/`. Without the field, both forms work. |
| `i18n` | `{ locales, defaultLocale, prefixDefault?, localeDetection?, cookie?, param?, domains? }`: locale negotiation and prefix in Rust ([i18n](i18n)). |
| `trustedProxies` | Proxies (CIDR or IP) whose `X-Forwarded-For` counts for the client IP. |
| `allowNet` | Hosts for the server's `fetch`, added to `OXACT_ALLOW_NET`. |
| `routeHandlers` | Default `bodyLimit` and `rateLimit` for [route handlers](route-handlers). |
| `server` | HTTP options: `compression`, `csp`, `frameOptions`, `referrerPolicy`, `hsts`, `rateLimit`. Order: flag or environment variable, then the config, then the default. |
| `images` | `<Image>` and the optimizer: `remotePatterns`, `sizes` (and `deviceSizes`/`imageSizes`, which add up), `formats`, `qualities`, `minimumCacheTTL`, `warnAbove`, `maxPixels`, `maxInputBytes`. See [Images](imagens). |
| `inlineCss`, `autoHydrate`, `speculation`, `budgets` | Only what's needed per route: inline CSS cap, pages without JS, Speculation Rules and budgets. See [Only what's needed](so-o-necessario). |
| `rsc` | `true` turns on React Server Components for the whole app (server → client only). See [Server Components](rsc). The plugin's `oxact({ rsc })` wins. |
| `telemetry` | OpenTelemetry: `endpoint`, `serviceName`, `headers`, `sampleRate`, `enabled`. The `OTEL_*` variables win. See [Observability](observabilidade). |
| `cache` | Shared cache: `store` (`memory`, `redis`, `disk`), `maxMemory`, `redis: { url, prefix }`, `disk: { dir, maxBytes }`. Flags and variables win. See [Cache](cache#across-replicas-and-restarts). |

Fields can be functions, async ones included (`async redirects() { … }`), as
in `next.config.js`.

### HTTP option precedence

For `server` and `trustedProxies`, the order is: command-line flag or
environment variable (`--csp`, `OXACT_CSP`...), then the config, then the
default. Only what was actually passed counts as a flag: `npm start`'s
default value doesn't override the config. `trustedProxies` adds to
`OXACT_TRUSTED_PROXIES` instead of replacing it. In dev, the `server`
section is read at startup.

### Asset option precedence

For `images`, `inlineCss`, `autoHydrate`, `speculation` and `budgets`: an
environment variable or build flag (`OXACT_AUTO_HYDRATE=0`,
`--strict-budgets`) beats `oxact({ ... })` in `vite.config.ts`, which beats
the config, which beats the default. Inside `images` and `budgets` they merge
field by field. The config is the recommended place; plugin options are for
overriding in a test or a single app.

### Patterns

| Pattern | Matches | Parameter |
|---|---|---|
| `/blog/:slug` | `/blog/hello` | `slug = "hello"` |
| `/docs/:path*` | `/docs`, `/docs/a/b` | `path = ""`, `"a/b"` |
| `/docs/:path+` | `/docs/a/b`, not `/docs` | `path = "a/b"` |
| `/a/:x?` | `/a`, `/a/1` | `x = ""`, `"1"` |
| `/post/:id(\\d+)` | `/post/12`, not `/post/abc` | `id = "12"` |
| `/(.*)` | everything | `0` |

In `destination` and in `headers` values, `:name` becomes the captured value.
The trailing slash is optional, and a dot is literal.

`has` and `missing` filter the rule by `header`, `cookie`, `query` or `host`;
`value` is a regular expression that must match the whole value:

```ts
{ source: "/", destination: "/en", has: [{ type: "header", key: "accept-language", value: "en.*" }] }
```

### Order per request

1. trailing slash (`trailingSlash`) and `redirects`;
2. `rewrites.beforeFiles`;
3. static files and `public/`;
4. [i18n](i18n): redirect to the prefix or rewrite to the locale;
5. [`app/proxy.ts`](proxy), on the `matcher` paths (with and without the locale prefix);
6. `rewrites.afterFiles` (when the URL isn't a static route);
7. the route, with its `policy`;
8. `rewrites.fallback` (when no route matched).

The `headers` are added to the response wherever it comes from. With
`redirects` or `rewrites`, client-side navigation asks the server before each
route change, so the same rule applies.

:::nota In dev and in the native build
In `npm run dev`, a config change applies on the next request. The build
without Node (`npm run build -- --native`) doesn't read the config yet and fails
if there is one.
:::
