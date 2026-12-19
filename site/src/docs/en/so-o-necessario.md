---
titulo: Less JavaScript
descricao: Measure hydration, route assets and potential RSC groups. Check the build budget against cold visits.
---

## When SSR skips hydration

At build time the plugin walks the module graph of each route (page, layouts
and `loading`, and everything they import, including `node_modules`). If
nothing uses state, effects, refs, `on*` handlers, class components, browser
APIs (`window`, `document`, `addEventListener`…), server actions or
`"use client"`, the route ships **no hydration JS**: no hydration bundle, no
`modulepreload`. `Link`s become plain `<a>`s.

```bash
$ oxact build --analyze
  rota (KB em brotli)                 JS       CSS    fontes     imagens  hidrata
  /                                 65.0       0.4       0.0         0.0  sim (useState em app/page.tsx)
  /precos                            0.0       0.4       0.0         0.0  não
  /midia                             0.0       0.9       1.1         4.7  não
```

The detection is conservative: when in doubt, it hydrates. Shipping JS by
mistake is better than breaking an interactive page. The framework itself is
left out of the analysis (a `Link` has an `onClick`, but a static page only
needs the `<a>`).

`export const hydrate` in `page.server.ts` always wins:

```ts app/dashboard/page.server.ts
export const hydrate = true; // force hydration
```

To turn the detection off for the whole app: `oxact({ autoHydrate: false })`
or `OXACT_AUTO_HYDRATE=0` at build time. In `npm run dev` every page
hydrates (HMR needs the client).

:::aviso What the detection cannot see
A handler built from a string (`props["on" + name]`) or a module that touches
the DOM without `window`/`document` escapes the analysis. In those cases, mark
the component with `"use client"` or export `hydrate = true`.
:::

## Per-route chunks and CSS

Each page and each layout is its own chunk. A route's HTML only has
`modulepreload` for the chunks it imports, and only the CSS its modules import:
there is no global stylesheet with the CSS of every page. `--analyze` shows the
list and the weight of each module.

## Inline critical CSS, with a cap

If all of a route's CSS fits in **14 KB of brotli** (the first TCP window), it
goes inline in a `<style>` in `<head>`. Above that, everything goes in `<link>`.
Never both.

- When hydrating and when navigating on the client, a stylesheet that came
  inline is not downloaded again.
- The cap is per page: the CSS is not multiplied per route as with Next's
  `inlineCss`.

```ts vite.config.ts
oxact({ inlineCss: 8 * 1024 }); // or false to always use <link>
```

## Third-party scripts: `<Script>`

```tsx app/layout.tsx
import { Script } from "@oxact/client/script";

<Script src="https://www.googletagmanager.com/gtag/js?id=G-X" strategy="afterInteractive" />
<Script src="/chat-widget.js" strategy="lazyOnload" onLoad={() => console.log("ready")} />
<Script src="/polyfill.js" strategy="beforeInteractive" />
```

| Strategy | When it loads |
|---|---|
| `beforeInteractive` | `<script>` in `<head>`: runs before hydration. |
| `afterInteractive` (default) | After the page becomes interactive (without JS: on `DOMContentLoaded`). |
| `lazyOnload` | When idle, after `load`. |

The same `src` is emitted once per page, even when several components use it,
and does not run again when navigating back to the route. On a page without
hydration, a loader of a few lines plays the client's role. The response's CSP
nonce goes on the scripts automatically (or through the `nonce` prop).

## Speculation Rules

On pages without JS, the server adds a `<script type="speculationrules">`: in
Chromium, hovering a link already fetches the next page. On pages that
hydrate, the `Link` prefetch does this by fetching the route's modules;
fetching the HTML too would download twice.

Links with `prefetch={false}` (rendered as `data-no-prefetch`),
`rel="nofollow"`, `download` or `target="_blank"` are left out.

```ts vite.config.ts
oxact({ speculation: "prerender" }); // or false
```

## `Link` header (103 Early Hints)

The SSR response carries a `Link: rel=preload` header with the route's CSS (when
not inline), its fonts and the `priority` image:

```text
link: </assets/rrfont-inter-latin-….woff2>; rel=preload; as=font; type="font/woff2"; crossorigin, </_oxact/image?url=…&w=3840&q=75>; rel=preload; as=image; fetchpriority=high; imagesrcset="…"; imagesizes="…"
```

A CDN such as Cloudflare stores this header and answers the next requests with
`103 Early Hints`: the browser starts downloading the font and the image before
the HTML arrives.

## Per-route budget

`npm run build` adds up, per route, the bytes on the wire for JS, CSS, fonts
and images, and warns about anything over the limit:

```bash
  rotas                      12    (8 sem JS, 1 acima do orçamento)
    aviso: /painel: JS 132.4 KB passa do orçamento de 100 KB
```

```ts vite.config.ts
oxact({ budgets: { js: 80 * 1024, css: 20 * 1024, fonts: 100 * 1024, images: 300 * 1024 } });
```

With `npm run build -- --strict-budgets` (or `budgets.strict`), going over is an
error. In CI, `node scripts/budgets.mjs dist` checks the same numbers.

## `npm run build -- --analyze`

Prints the per-route table in the terminal and writes `dist/analyze.html`, with
the weight of each JS module and of each CSS file, font and image, route by
route.

## Where to configure

The examples above use `oxact({ ... })` in `vite.config.ts`, but the
recommended place is `oxact.config.ts`, with the same fields at the top
level:

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  inlineCss: 8 * 1024,
  speculation: "prerender",
  budgets: { js: 80 * 1024 },
});
```

When both exist, the plugin wins field by field; environment variables and
build flags beat both. See [the precedence](configuracao#asset-option-precedence).

## Budget and actual traffic

Run `npm run build -- --analyze --strict-budgets` and open `dist/analyze.html` or `dist/client/.vite/oxact.json`. The build estimates transfer sizes using Brotli when available. Read `reason` if `autoHydrate: null`. With `jsPotential: true`, the budget includes potential RSC client groups and their static dependencies. A strict limit may fail even when a visit downloads no JS.

On a cold visit, separate external JS, HTML, inline Flight and later imports. Count inline bytes once within HTML. Check your own scripts. Preserve hydration for interactive controls.
