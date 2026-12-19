---
titulo: PPR
descricao: The page shell leaves Rust's cache on the first byte, even for signed-in users; only the holes run per request. Plus traffic-guided cache warming after a restart.
---

A page with PPR (*partial prerendering*) has two parts:

- the **shell**: everything that is the same for everyone (layout, navigation, the product list, the footer). It is prerendered once, **without the session or headers**, and kept in Rust's cache;
- the **holes**: the `<Suspense>` boundaries that read the request (session, `cookies()`, `headers()`, `connection()`) or a `<Dynamic>`. They run on every request.

On each request, Rust sends the shell on the first byte, without running JS, and in parallel asks the isolate for the holes only, which arrive in the same stream.

## Turning it on for a route

:::abas
```ts app/vitrine/page.server.ts
export const ppr = true;
// Optional: lifetime, tags and query of the shell (without it, it lasts until a revalidate).
export const cache = { revalidate: 3600, tags: ["vitrine"] };

export async function loader() {
  return { products: await listProducts() }; // runs in the prerender, without a session
}
```
```tsx app/vitrine/page.tsx
import { Dynamic, useSession } from "@oxact/client";

export default function Shop({ data }: PageProps<Data>) {
  return (
    <main>
      <List products={data.products} />          {/* shell */}
      <Dynamic fallback={<p>loading…</p>}>       {/* hole */}
        <Greeting />
      </Dynamic>
    </main>
  );
}

function Greeting() {
  const session = useSession();
  return <p>{session ? `Hi, ${session.user}` : "Hi, visitor"}</p>;
}
```
:::

## How holes are marked

| In the shell (prerender) | What happens |
|---|---|
| `useSession()`, `headers()`, `cookies()`, `connection()` in a component | the nearest `<Suspense>`/`<Dynamic>` becomes a hole |
| `<Dynamic fallback>…</Dynamic>` | an explicit hole, reading nothing |
| `<Suspense>` waiting on I/O (fetch, database) | a hole (the prerender doesn't wait for I/O) |
| `cache.wrap`, `"use cache"`, `<Cached>` | goes into the shell (the prerender waits for the computation and renders again) |
| reading the request **outside** any `<Suspense>` | **build error**: the shell doesn't complete |
| `headers()`/`cookies()` in the **loader** or `generateMetadata` | **error**: they run in the prerender |

The `<Suspense>` fallback is part of the shell, so it can't read the request either. A common pattern is the user badge in the layout:

```tsx app/layout.tsx
<Dynamic fallback={<Link href="/account">Sign in</Link>}>
  <UserBadge />
</Dynamic>
```

On routes without `ppr`, `<Dynamic>` is a plain `<Suspense>`: it renders right away.

## Security: the shell never sees the request

The prerender only receives the canonical URL (query parameters outside `cache.query` are dropped), the nonce marker and the client modules. There is no session, cookie or header to leak, even if the code tries to read them: whatever reads them becomes a hole. `tests/smoke/ppr.mjs` checks that the shell is byte-for-byte identical with and without a session, cookie and header.

**CSP**: the shell is shared, the nonce isn't. The prerender uses a random marker, and Rust swaps it for each response's nonce while sending.

## Cache, invalidation and headers

- `revalidateTag("vitrine")` and `revalidatePath("/vitrine")` drop the shell, as with ISR. The next request goes through SSR (MISS) and the shell is rebuilt in the background.
- The response with holes is `private, no-store`, with `x-oxact-cache: HIT|STALE|MISS` and `x-oxact-ppr: resume`.
- The `Link` header (preload for CSS, fonts and the `priority` image) comes from the shell.
- Streaming compression covers the shell and the holes together.
- `npm run build` prerenders the shell of every `ppr` route to check it; the cached shell is created on the first request (or by warming).
- In `npm run dev`, every request runs the prerender and the resume (nothing is cached), and `x-oxact-cache` is `DEV`.

## Limits

- In RSC mode (`rsc: true`), `ppr` is a build error.
- `notFound()`/`redirect()` inside a hole don't change the status (the shell has already been sent).
- A page reading `searchParams` outside the `cache.query` list only sees the list.
- A `<Script>` registered inside a hole doesn't make it into the `<head>`.

## Traffic-guided cache warming

After a restart, ISR pages and shells start cold. With `server.warm`, the binary counts hits on cacheable URLs (ISR, SSG or PPR), writes the most requested ones to `warm.json` and, on the next boot, renders them **before listening on the port**:

```ts oxact.config.ts
export default defineConfig({
  server: {
    warm: { dir: ".oxact", top: 100, interval: 60, budgetMs: 10000 },
  },
});
```

| Option | Default | |
|---|---|---|
| `dir` | `.oxact` | where `warm.json` lives (`OXACT_WARM_DIR` overrides it and turns warming on) |
| `top` | 100 | how many URLs to record and warm (`OXACT_WARM_TOP` overrides it) |
| `interval` | 60 | seconds between writes (SIGTERM also writes) |
| `budgetMs` | 10000 | cap on warming at boot; `0` warms in the background |
| `record` | `true` | `false`: only warms, doesn't count or write |

- Only requests **without a session** count, and only the **canonical** URL (query parameters outside the route's `cache.query` are already gone).
- Memory is bounded: at most `8 × top` counters; when full, counters are halved and cold URLs are dropped.
- Warming goes through the whole edge (config rules, proxy, policies) as an anonymous request.
- `npm run build -- --warm warm.json` does the same at build time: cacheable URLs from the file go into the executable and the first request is already a HIT.

Numbers (TTFB, CPU per request and HIT rate after a restart) are in `docs/BENCHMARKS.md#ppr-e-aquecimento-fase-15`.

## With the rest of Oxact

The reasoning behind the choices is in `docs/adr/0017-ppr-nativo.md`.

- **Draft mode** ([preview](cache#rascunho)): in preview there's no PPR (the page is rendered whole, on the spot, and `private, no-store`), warming doesn't count the request and `"use cache"` computes on the spot without reading or writing the cache. `draftMode()` in the loader of a `ppr` route is `false` during the prerender.
- **i18n**: there's one shell per locale (the internal path already carries the locale, `/pt/vitrine`). `getLocale()` works in the shell, and `"use cache"` adds the locale to the key.
- **Distributed cache** ([Redis and disk](cache#across-replicas-and-restarts)): the shell goes to L1 and L2 with the build hash, like ISR pages. Another replica (or the next boot, with disk) serves it without prerendering again, and the PPR route reaches it through the same channel as ISR routes. `revalidateTag` propagates between replicas.
- **Zero-downtime restart** (`--handoff`): the old instance writes `warm.json` and sends the hot URLs over the control socket; the new one warms the cache with them before taking over (up to 20 s), while the old one keeps serving.
- **Sessions** with sliding renewal: the renewal `Set-Cookie` goes out in the headers, before the shell; the holes see the same session.
- **OpenTelemetry**: `ppr shell` spans (with `HIT`, `STALE`, `MISS` or `DEV`) and `ppr resume` spans (until the last chunk of the holes), children of the request.
