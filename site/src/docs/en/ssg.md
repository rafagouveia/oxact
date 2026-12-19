---
titulo: Static pages
descricao: generateStaticParams, prerendered HTML inside the executable, dynamicParams and build --static for a site without a server.
---

On this page you will prerender pages at build time, see where the HTML goes and export a whole static site with `npm run build -- --static`.

## What the build prerenders

At the end of `npm run build`, the app's own snapshot renders the routes that can already be served from the cache:

- routes without parameters that have [`cache`](cache#isr) (ISR);
- routes with `export const dynamic = "force-static"`;
- the URLs listed by `generateStaticParams`.

Everything else stays as before: rendered on each request, streamed. Routes with a `policy` are skipped (they depend on the session).

:::abas
```ts app/blog/[slug]/page.server.ts
import { posts } from "../_posts";

// The URLs the build prerenders.
export function generateStaticParams() {
  return posts.map((post) => ({ slug: post.slug }));
}

// Not in the list: 404 (the loader does not run).
export const dynamicParams = false;

export function loader({ params }: { params: { slug: string } }) {
  return posts.find((post) => post.slug === params.slug);
}
```
```ts app/about/page.server.ts
// No parameters and no loader: static.
export const dynamic = "force-static";
```
:::

The build summary shows what was prerendered and what stayed dynamic:

```text
  páginas estáticas       4     6.2 KB → 2.8 KB em brotli (97 ms)
    dinâmicas (13): /admin/financeiro, /tarefas/[id], /docs/[...slug], …
    aviso: /tarefas: respondeu 500 (fica de fora; renderizada na primeira requisição)
```

A page that fails at build time (a loader that needs the database without `DATABASE_URL`, for example) is just left out, with a warning. The build passes `DATABASE_URL` and `OXACT_ALLOW_NET` to the loaders when they are set. `OXACT_SSG_VERBOSE=1` shows why each route stayed dynamic.

## Where the HTML goes

- The HTML goes **already compressed** (brotli level 11 and gzip) to `dist/server/prerender/`, with a `manifest.json`.
- `npm run build -- --binary` puts the pages **inside the single executable**.
- On boot, the pages enter the [ISR](cache#isr) **already warm**: the first request to each one is already a `HIT`, without touching V8.

A listed page without `cache` stays cached until a `revalidatePath`/`revalidateTag` or a new build. With `cache = { revalidate: 60 }`, it is regenerated in the background after the deadline, like any ISR page. The CSP repeats the nonce the build put in the scripts.

## `page.server.ts` options

| Export | Values | What it does |
|---|---|---|
| `generateStaticParams` | `() => Params[]` (may be `async`) | URLs to prerender. A catch-all takes a list: `{ slug: ["guide", "routes"] }` |
| `dynamicParams` | `true` (default), `false` | `false`: a parameter not in the list is a 404, in SSR and in client navigation |
| `dynamic` | `"auto"` (default), `"force-static"`, `"force-dynamic"` | `force-static`: prerender and keep in the cache. `force-dynamic`: never, not even with `--static` |

With the default `dynamicParams`, a parameter not in the list is rendered on the first request and also cached.

## Static site: `build --static`

```bash
$ oxact build --static site/
  site estático           5 páginas + 8 arquivos, 13.7 KB de HTML (30 ms)  site/
```

Like Next's `output: 'export'`: every page becomes HTML, and the folder can go to any static host (Nginx, GitHub Pages, a bucket behind a CDN).

| File | Comes from |
|---|---|
| `index.html`, `about.html`, `blog/first.html` | Each page (with `trailingSlash: true`, `about/index.html`) |
| `404.html` | `not-found.tsx` |
| `robots.txt`, `sitemap.xml`, `manifest.webmanifest` | The metadata files |
| `feed.json` | A `route.ts` with only `GET` and `export const dynamic = "force-static"` |
| `assets/…` | The client JS and CSS |

Pages hydrate normally. Client navigation asks the server for the route data; on a static site that request fails and the browser loads the whole page, which already exists as HTML.

The build **fails with the list** of what needs a server:

```text
Error: o app precisa de servidor; `--static` não consegue exportar:
  - /api/eco: route handler dinâmico (só GET com `export const dynamic = "force-static"` e sem parâmetros vira arquivo)
  - /tarefas/[id]: rota com parâmetros sem generateStaticParams
  - /admin: tem policy (depende da sessão)
  - server actions (app/tarefas/actions.ts#criarTarefa)
  - app/proxy.ts roda a cada requisição
  - oxact.config: redirects, rewrites ou headers precisam do servidor
```

A page that reads `headers()`, `cookies()` or calls `connection()` is refused too. Images with `<Image>` go through `/_oxact/image`, which needs the server: the build warns, and `images: { unoptimized: true }` in `oxact.config.ts` fixes it.

:::nota Numbers
In an app with 500 blog pages (release binary): prerendering takes about 0.3 s of the build (688 KB of HTML → 162 KB in brotli), boot time does not change measurably, and the first request to a post is served in 0.4 to 1.5 ms (`HIT`), against about 29 ms without SSG (`MISS`, the first render on a fresh isolate).
:::
