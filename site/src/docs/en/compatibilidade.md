---
titulo: Libraries
descricao: Which libraries and APIs run on the Oxact server, and what to use instead of what doesn't.
---

This page answers "does this library work here?". It gives the general rule, the table of what has been tested and the alternatives for what doesn't run.

## The general rule

Server code runs in an embedded V8, **without Node**. What exists are the Web APIs standardized by WinterTC (the same set that Cloudflare Workers, Deno and Vercel Edge offer): `fetch`, `Request`, `Response`, streams, `URL`, Web Crypto.

:::dica Rule of thumb
If the library runs on Cloudflare Workers, it will likely run here. If it asks for `fs`, `net`, `child_process` or a native module (`.node`), it won't.
:::

Nothing changes in the browser: client code is plain React, bundled by Vite.

## APIs available on the server

| Group | Globals |
|---|---|
| Network | `fetch`, `Request`, `Response`, `Headers`, `FormData` (`fetch` only reaches the hosts in `OXACT_ALLOW_NET`) |
| Streams | `ReadableStream`, `WritableStream`, `TransformStream` and friends |
| Text and data | `TextEncoder`, `TextDecoder`, `TextEncoderStream`, `TextDecoderStream`, `atob`, `btoa`, `structuredClone`, `Blob`, `File` |
| URL | `URL`, `URLSearchParams` |
| Cryptography | `crypto.subtle`, `crypto.randomUUID()`, `crypto.getRandomValues()` |
| Events and cancellation | `Event`, `EventTarget`, `CustomEvent`, `AbortController`, `AbortSignal`, `DOMException` |
| Time | `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval`, `performance` |
| Internationalization | Full `Intl`, with ICU data embedded (pt-BR and the other locales) |
| Other | `console` (output to the process's terminal) |

There is no `process`, `Buffer`, `require`, `__dirname`, `setImmediate` or `WebSocket`. Their absence is deliberate: many libraries detect Node through these globals and would switch to a code path that doesn't work here.

## Compatibility table

| Tool | Status | How to use |
|---|---|---|
| React 19 (Suspense, `use`, transitions) | ✅ tested | Streaming SSR and hydration |
| Zod 4 | ✅ tested | action schemas |
| SQLite | ✅ tested | `DATABASE_URL=sqlite:` |
| Postgres | ✅ tested (Rust layer and ops) | `DATABASE_URL=postgres://` |
| MySQL / MariaDB | ⚠️ compiles, not tested against a server | `DATABASE_URL=mysql://` |
| Drizzle ORM | ✅ tested (sqlite-proxy) | `@oxact/server/drizzle` |
| Kysely | ✅ tested (SQLite, transactions) | `@oxact/server/kysely` |
| Prisma | ⏳ not supported yet | requires the WASM query compiler in the bundle |
| Tailwind v4, CSS Modules, global CSS | ✅ tested (Tailwind with `@tailwindcss/vite`) | CSS in SSR in dev and production, in a single `<link>` |
| UI libraries (shadcn/ui, Radix…) | ✅ expected | they're React and CSS |
| `fetch`, `Request`, `Response`, `Headers` | ✅ tested | allow hosts in `OXACT_ALLOW_NET` |
| Web Crypto (`crypto.subtle`, `randomUUID`) | ✅ tested | global `crypto` |
| SDKs with Workers support (Stripe, OpenAI, Resend…) | ⚠️ expected | need the host allowed for `fetch` |
| `Intl` (pt-BR etc.) | ✅ tested | embedded ICU data |
| Node APIs (`fs`, `net`, `child_process`) | ❌ by design | use the framework's APIs |
| JS database drivers (`pg`, `postgres`, `mysql2`) | ❌ by design | use `db` (driver in Rust) |
| Native modules (`sharp`, `bcrypt`) | ❌ | `hashPassword`/`verifyPassword` in Rust |

✅ tested: there is a test in the repository. ✅ expected / ⚠️ expected: follows the general rule, with no dedicated test. ⚠️ compiles: the code exists, with no test against a real server.

## Next.js APIs

To migrate a whole app, run `migrate <folder>`: see [Migrating from Next.js](migrar-do-next), with the table of every `next/*` API.

| Next API | Status | In Oxact |
|---|---|---|
| Route handlers (`route.ts`) | ✅ tested | [route handlers](route-handlers), with streaming and SSE |
| `next/headers` (`headers`, `cookies`, `connection`) | ✅ tested | `@oxact/server/headers`; in components, only during SSR |
| `middleware.ts` / `proxy.ts` | ✅ tested | [`app/proxy.ts`](proxy) and `ProxyResponse`; doesn't run for static files |
| `redirects`, `rewrites` and `headers` from `next.config` | ✅ tested | [`oxact.config.ts`](configuracao#oxact-config-ts), applied in Rust |
| `metadata`, `generateMetadata`, `viewport` | ✅ tested | [metadata](metadata) |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | ✅ tested | at the root of `app/`, cached |
| `error.tsx`, `not-found.tsx`, `global-error.tsx` | ✅ | `error.tsx` also during SSR |
| `forbidden()`, `unauthorized()` | ✅ tested | with `forbidden.tsx`/`unauthorized.tsx` and `policy` in Rust |
| React Server Components (`"use client"`, `async` Server Components) | ✅ tested | [Server Components](rsc) with `rsc: true`, server → client direction only |
| Server Functions in Flight (inline `"use server"`, no-JS `<form action>`) | ❌ by design | JSON [actions](actions), validated in Rust |
| PPR / Cache Components | ✅ tested | [`export const ppr = true`](ppr): the shell leaves Rust's cache, holes run per request; not in RSC mode |
| `"use cache"`, `cacheLife`, `cacheTag` | ✅ tested | [sugar over `cache.wrap`](cache#use-cache); module-level functions only |
| `unstable_cache`, `updateTag`, `refresh` | ❌ by design | [`cache.wrap` and `revalidateTag`](cache) |
| Traffic-guided prerendering (TPR) | ✅ tested | [`server.warm`](ppr#traffic-guided-cache-warming), no CDN |
| Generated `opengraph-image`, `icon.tsx` | ❌ not yet | |
| `template.tsx` | ⚠️ through the codemod | becomes `layout.tsx` when the folder has none |
| Parallel and intercepting routes | ❌ not yet | |
| `next/link`, `next/navigation`, `next/image`, `next/font`, `next/server`, `next/cache`... | ✅ / ⚠️ | the `@oxact/next` layer and the `nextCompat()` plugin: [Next APIs](next-api) |

## Alternatives for what doesn't run

| You'd use | Use in Oxact |
|---|---|
| `pg`, `postgres`, `mysql2`, `better-sqlite3` | [`db`](dados) from `@oxact/server/db`. Pool, TLS and credentials live in Rust. |
| Prisma | Drizzle (`@oxact/server/drizzle`) or Kysely (`@oxact/server/kysely`) |
| `bcrypt`, `argon2` (native) | `hashPassword` and `verifyPassword` from `@oxact/server/actions` |
| Node's `crypto` (`createHash`, `randomBytes`) | `crypto.subtle.digest()`, `crypto.getRandomValues()` |
| `axios`, `node-fetch`, `got` | global `fetch` |
| `Buffer` | `Uint8Array`, `TextEncoder`/`TextDecoder`, `atob`/`btoa` |
| `fs` to read project files | `import` JSON or with `?raw` (Vite inlines it into the bundle), or store it in the database |
| `fs` to write files | the database or a storage service reached through `fetch` |
| `process.env` | not available at run time; see below |
| Redis as a cache | [`cache`](cache) from `@oxact/server/cache` (in memory, per process) |
| `cookie`, `express-session`, `iron-session` | the framework's [session](sessao) (`session.signIn`, `useSession`); for other cookies, `cookies()` from `@oxact/server/headers` |
| `next/headers`, `NextResponse` | `@oxact/server/headers` and `ProxyResponse` from `@oxact/server/proxy` (or `NextResponse` from `@oxact/next/server`) |
| `sharp` (images) | generate the variants at build time or use an image service through `fetch` |

:::aviso Environment variables in code
Server code doesn't read environment variables at run time: there is no `process.env`. The variables on the [Configuration](configuracao) page configure the framework. `process.env.NODE_ENV` is replaced with `"production"` at build time.
:::

## How to test a library

1. Import the library in a `page.server.ts` or in an action and call the function you're going to use.
2. Run `npm run dev`. If it uses a Node API, the error shows up in the terminal (for example, `process is not defined` or `Buffer is not defined`).
3. If it makes network calls, allow the host in `OXACT_ALLOW_NET`.
4. Run `npm run build`. If it does something at module level that needs the network, the database or the cache, the snapshot fails here. See [Debugging and diagnostics](depuracao).

## Platforms

The CLI has prebuilt binaries for:

- Linux x64 (glibc)
- Linux arm64 (glibc)
- macOS arm64

Tested end to end on Linux x64. To run Vite in `dev` and `build`, you need Node 24+ or Bun.
