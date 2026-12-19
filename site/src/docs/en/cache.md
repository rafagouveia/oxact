---
titulo: Cache
descricao: Whole pages in cache (ISR), cached fragments with <Cached>, data caching, and invalidation by tag or path.
---

On this page you'll store whole pages, page fragments and query results in Rust's cache, and invalidate all of them when the data changes. All three use the same in-memory cache, shared by every isolate in the process.

| Mechanism | What it stores | Works for signed-in users? |
|---|---|---|
| ISR (`cache` in `page.server.ts`) | The HTML of the whole page | No |
| `<Cached>` | The HTML of a fragment | Yes |
| `cache.wrap` / `get` / `set` | Any JSON value | Yes |

In `npm run dev` there is no ISR and `<Cached>` stores nothing, so HMR always shows the new code. Test caching on a production build.

## ISR

A session bypasses full-page ISR. The shared [PPR](ppr) shell is a separate case. Keep private content out of shared fragments. ISR capture and regeneration limit stored bodies to 5 MiB. This cap does not limit response size or total process memory.

The cache rejects new responses with `Set-Cookie` or `Cache-Control` containing `private`, `no-cache` or `no-store`. Invalidate older entries when making a page private.

Export `cache` from the route's `page.server.ts`:

```ts app/tarefas/page.server.ts
import type { PageCache } from "@oxact/client";

export const cache: PageCache = { revalidate: 30, tags: ["tarefas"], query: ["pagina"] };

export async function loader() {
  // …
}
```

- `revalidate`: seconds until the page goes stale.
- `tags`: names to invalidate with `revalidateTag()`.
- `query`: query string parameters that are part of the key. Default: none.

The first request renders the page and stores the HTML, already compressed with brotli and gzip. The following ones are served by Rust without touching V8: neither the loader nor React runs.

<div data-widget="isr"></div>

The `x-oxact-cache` header tells you what happened:

| Value | Meaning |
|---|---|
| `HIT` | Served from the cache, within its lifetime. |
| `STALE` | Served from the cache, but the lifetime has passed. A regeneration started in the background. |
| `MISS` | Rendered just now. Shows up on every page rendered in production, with or without ISR. |

```bash
$ curl -sI http://127.0.0.1:3000/tarefas | grep -i "x-oxact-cache"
x-oxact-cache: HIT
```

### How the lifetime works

- **Stale-while-revalidate:** after `revalidate` seconds, the old version keeps being served while **one** regeneration runs in the background. Nobody waits for the render.
- If the regeneration fails, the old version stays and the error goes to the log.
- The old version is kept for up to 10 times `revalidate` (at least 60 s). After that, the next request is a `MISS`.
- **Coalescing:** several simultaneous `MISS`es for the same URL wait for a single render instead of each one rendering.

### What goes into the cache

- The key is the path plus the parameters listed in `query`. With `query: ["pagina"]`, `/produtos?pagina=2` and `/produtos?pagina=3` are different pages, and `/produtos?utm_source=x` is the same page as `/produtos`.
- Parameters outside the list don't reach the loader or the page: it is rendered with the canonical URL, without them. So a flood of `?x=1`, `?x=2`… doesn't fill the cache or evict legitimate pages.
- Only 200 responses. A 404, a redirect or an error is never stored.
- Pages over 5 MiB are not stored.
- The response also carries `cache-control: public, max-age=0, s-maxage=<revalidate>, stale-while-revalidate=<seconds>`, so a CDN in front can cache it. The window matches the server's: up to 10 times `revalidate` (at least 60 s) minus `revalidate`.
- Each stored page has a strong ETag. A matching `If-None-Match` answers `304` with no body.

:::nota Reading the request leaves ISR
A page that calls `headers()`, `cookies()` or `connection()` (in the loader, in
`generateMetadata` or while rendering) depends on the request: it goes out with
`cache-control: private, no-store` and is never stored, even with `cache` in
`page.server.ts`.
:::

:::nota Sessions never use ISR
A request with the session cookie never gets a page from the cache and never produces one. The HTML goes out with `cache-control: private, no-cache`. The loader receives `session: null` when the page is generated for the cache.
:::

## Fragment cache: `<Cached>`

`<Cached>` stores the HTML of one part of the page. The page is still rendered on every request, but the cached part is skipped. Unlike ISR, it works on pages for signed-in users: the rest of the page may depend on the session, the fragment may not.

```tsx app/produtos/[id]/page.tsx
import { Cached, type PageProps } from "@oxact/client";
import { Carrinho } from "../../_components/carrinho";
import { FichaTecnica } from "./ficha-tecnica";
import type { Data } from "./page.server";

export default function Produto({ data }: PageProps<Data>) {
  return (
    <main>
      <Carrinho /> {/* depends on the user: always rendered */}
      <Cached id={`produto:${data.produto.id}`} ttl={300} tags={["produtos"]}>
        <FichaTecnica produto={data.produto} /> {/* same for everyone: comes from the cache */}
      </Cached>
    </main>
  );
}
```

| Prop | Default | What it does |
|---|---|---|
| `id` | required | Identifies the content. Include everything that sets it apart: id, language, page. |
| `ttl` | 60 | Seconds in the cache. |
| `tags` | `[]` | Invalidation with `revalidateTag()`. |

<div data-widget="fragmento"></div>

In the browser, the fragment hydrates as usual and stays interactive. In the [benchmark](benchmarks), the heavy page with its table inside `<Cached>` was 7–9× faster than the same page without caching.

### Restrictions

The fragment is rendered separately, synchronously and without the session. Inside `<Cached>`:

- **No session:** `useSession()` returns `null` on the server, and the stored HTML is the same for everyone. Keep user content outside the fragment.
- **No `useId`:** the id generated separately won't match the one from hydration.
- **No async data:** no `use(promise)` and no Suspense waiting on data. Load everything in the loader and pass it through props.
- **The `id` is the key:** if the content changes with something that is neither in the `id` nor in the `tags`, the cache shows the wrong version until the `ttl` expires.

## Data cache

To store the result of a query or an external API, use `cache` from `@oxact/server/cache` in the loader or in the action:

```ts app/page.server.ts
import { cache } from "@oxact/server/cache";
import { db } from "@oxact/server/db";

export async function loader() {
  const ranking = await cache.wrap(
    "ranking:semana",
    () => db.query("select produto, sum(qtd) as total from vendas group by produto order by total desc limit 10"),
    { ttl: 120, tags: ["vendas"] },
  );
  return { ranking };
}
```

| Function | What it does |
|---|---|
| `cache.wrap(key, fn, { ttl, tags })` | Returns from the cache, or calls `fn`, stores the result and returns it. Simultaneous calls in the same isolate wait on the same `fn`. |
| `cache.get<T>(key)` | The value, or `undefined` (this process's memory only). |
| `cache.lookup<T>(key)` | Like `get`, also checking the shared store (Redis, disk). Returns a promise. |
| `cache.set(key, value, { ttl, tags })` | Stores. Default `ttl`: 60 s. |
| `cache.delete(key)` | Removes. |

Values go through JSON (a `Date` comes back as a string). The cache is bounded by memory (256 MiB, counting pages, fragments and data) and evicts entries when full. `cache.get` reads only this process's memory; `cache.wrap` and `cache.lookup` also check the [shared store](#across-replicas-and-restarts), if there is one.

## Invalidation

In an action, after writing:

```ts app/tarefas/actions.ts
import { revalidatePath, revalidateTag } from "@oxact/server/cache";

revalidateTag("tarefas");            // ISR pages, <Cached> and data with this tag
revalidatePath("/tarefas");          // ISR pages for this path, with any query
revalidateTag("tarefas", "resumo");  // accepts several
```

Invalidation deletes the entries immediately: the next request is a `MISS`, not a `STALE`. Use tags when the same data shows up on several pages; use `revalidatePath` when only that URL changes.

## `"use cache"` {#use-cache}

For people coming from Next, the `"use cache"` directive is another way to write the data cache and `<Cached>`.

Sugar over [`cache.wrap`](cache#data-cache) and the fragment cache, for people coming from Next. It isn't a new cache matrix: the result goes to the same Rust cache, with HIT, STALE and MISS.

```ts app/produtos.ts
import { cacheLife, cacheTag } from "@oxact/server/cache";

export async function products(category: string) {
  "use cache";
  cacheLife("minutes");
  cacheTag("products");
  return db.query("select * from products where category = ?", [category]);
}
```

```tsx app/produto/reviews.tsx
// A component: the HTML goes into the fragment cache (like <Cached>).
function Reviews({ id }: { id: number }) {
  "use cache";
  cacheLife("hours");
  return <Stars id={id} />;
}
```

### Rules

- An **`async` function** (the result must be JSON) or a **component** (capitalized name, not `async`).
- **Module level only.** In an inner function, captured variables wouldn't be part of the key: that's a build error. So is `"use cache"` at the top of a file.
- **The key** is the file, the name, the module hash (a deploy with new code doesn't read results from the old code) and the arguments (or props), serialized with sorted keys. A function, `Map`, class instance or circular object as an argument is an error; so are arguments above 4 KB.
- **No request inside.** `headers()`, `cookies()`, `connection()` and `useSession()` are a build error (when imported from Oxact) and, again, a runtime error. The result is shared between users: pass what you need as an argument.
- In the browser (a component that hydrates), it's a plain function.
- With PPR, the result goes into the shell.
- With i18n, the locale is part of the key; in draft mode, it computes on the spot, without the cache.

### `cacheLife` and `cacheTag`

| Profile | `revalidate` | `expire` |
|---|---:|---:|
| `"seconds"` | 1 s | 1 min |
| `"minutes"` | 1 min | 1 h |
| `"hours"` | 1 h | 1 day |
| `"days"` | 1 day | 1 week |
| `"weeks"` | 1 week | 30 days |
| `"max"` | 30 days | 1 year |
| default | 15 min | 1 day |

After `revalidate`, the function returns the stale value and recomputes in the background (once per key); after `expire`, the value is gone. `cacheLife({ revalidate: 30, expire: 600 })` works too. In a component, `revalidate` is the lifetime of the HTML.

`cacheTag("products")` gives the tag for `revalidateTag("products")` to invalidate.

### What doesn't exist (on purpose)

`unstable_cache`, `updateTag`, `refresh`, `revalidateTag(tag, profile)` and `"use cache: private"`. Refreshing after an action already reads what it wrote, and the rule for user data stays the same: it doesn't go into a shared cache.

In the native build (`--native`), `"use cache"` is a build error (the transform lives in the Vite plugin).

## Draft mode {#rascunho}

Draft mode shows the CMS draft to whoever is editing, while everyone else
keeps getting the cached page. It is Next's `draftMode()`, in
`@oxact/server/headers`.

### Turning it on and off

A secret-protected route handler enables the preview and sends you to the page:

```ts app/api/preview/route.ts
import { draftMode } from "@oxact/server/headers";
import { PREVIEW_SECRET } from "../../_secrets";

export async function GET(request: Request) {
  const url = new URL(request.url);
  if (url.searchParams.get("secret") !== PREVIEW_SECRET) {
    return new Response("invalid secret", { status: 401 });
  }
  (await draftMode()).enable();
  const slug = url.searchParams.get("slug") ?? "";
  // App paths only: no open redirect.
  const target = slug.startsWith("/") && !slug.startsWith("//") ? slug : "/";
  return new Response(null, { status: 307, headers: { location: target } });
}
```

`(await draftMode()).disable()` in another route handler turns it off. The
server has no `process.env` at runtime: a module imported only by server code
(route handlers, `page.server.ts`) never reaches the browser, and can export
the secret from Vite's `define` at build time.

### In the page

```ts app/blog/[slug]/page.server.ts
import { draftMode } from "@oxact/server/headers";

export const cache = { revalidate: 3600, tags: ["posts"] };

export async function loader({ params }: { params: { slug: string } }) {
  const { isEnabled } = await draftMode();
  return fetchPost(params.slug, { draft: isEnabled });
}
```

`draftMode().isEnabled` works in the loader, `generateMetadata`, Server
Components, route handlers and the proxy. Reading it does not make the page dynamic.

### What Rust guarantees

- The `rr_draft` cookie is **signed by Rust** (HMAC-SHA256, with a key derived
  from `OXACT_SECRET`, different from the session key), `HttpOnly`,
  `SameSite=Lax`, `Secure` like sessions, and lasts one day. JS only asks to
  "enable" or "disable"; the value never comes from it, and the token never
  reaches JS.
- With a valid cookie, the request **neither reads nor writes** ISR, SSG pages
  or `<Cached>`, at any layer (memory, Redis or disk), and `cache.wrap`
  computes on the spot. `cache.get`/`lookup` find nothing, `cache.set`/`delete`
  do not write, and `revalidateTag`/`revalidatePath` are ignored (with a log
  warning): a preview never invalidates the published version nor publishes
  invalidation to other replicas. A server action still invalidates normally. The response goes out
  with `Cache-Control: private, no-store`: no CDN stores it.
- JS learns about the preview through a header only Rust sets
  (`x-oxact-draft`); the same header from the browser is dropped, and a
  forged or expired cookie counts as "no preview".
- `tests/smoke/fase15d.mjs` checks that the first visit of a URL in preview
  leaves nothing in the cache: the next public visit is a `MISS` with the
  published version.

### Differences from Next

| Next | Oxact |
|---|---|
| `draftMode()` from `next/headers` | `draftMode()` from `@oxact/server/headers` |
| `__prerender_bypass` cookie | `rr_draft`, signed by Rust |
| `SameSite=None` (for the CMS iframe) | `SameSite=Lax`; a preview inside a cross-site iframe does not send the cookie |
| `enable()` in Server Actions | only in route handlers and the proxy |

## Across replicas and restarts

By default the cache lives in process memory. With a store behind it, it is shared across replicas (Redis) or survives a restart (disk). Memory stays in front: a `HIT` never leaves the process.

:::abas
```ts oxact.config.ts
export default defineConfig({
  cache: { store: "redis", redis: { url: "redis://cache:6379", prefix: "shop" } },
});
```
```ts oxact.config.ts (disk)
export default defineConfig({
  cache: { store: "disk", disk: { dir: "/var/lib/shop/cache", maxBytes: 2 * 1024 ** 3 } },
});
```
:::

Or with variables only: `REDIS_URL=redis://cache:6379` turns on Redis, `OXACT_CACHE_DIR=/var/lib/shop/cache` turns on disk. Flags and variables win over the config (see [Configuration](configuracao)).

| | Redis | Disk |
|---|---|---|
| What for | Several replicas behind a load balancer | One instance that must not start cold |
| ISR pages, `cache.set`, tags | Shared across replicas | Written already compressed; restored on boot with their age |
| `revalidateTag` / `revalidatePath` | Reach every replica through pub/sub | Delete the files: the page doesn't come back after a restart |
| Limit | Redis's (each key has `PX` equal to its TTL) | `disk.maxBytes` (default 1 GiB); whatever expires first goes first |

How it works:

- **Writes**: memory right away; a single queue carries the copy to the store, without the isolate waiting. Disk writes are atomic (temporary file and `rename`).
- **Reads**: `cache.get` and `<Cached>` read memory only; `cache.wrap`, `cache.lookup` and ISR fall back to the store on a memory miss and refill memory.
- **Invalidation**: local right away, then the store, then a message to the other replicas.

Pages and `<Cached>` fragments in the store are valid only for the build that produced them: after a deploy, old HTML (pointing to assets that no longer exist) is discarded. SSG pages enter on boot only where the disk didn't bring a newer version, and stay out of Redis.

:::nota Eventual consistency
Whoever called `revalidateTag` sees the effect immediately. The other replicas see it when the message arrives: about 1.4 ms with a local Redis; over the network, add the latency to Redis. There is no global order across replicas: the last write to reach Redis wins. If Redis goes down, memory keeps serving and lost invalidations expire by TTL.
:::
