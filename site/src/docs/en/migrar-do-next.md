---
titulo: Migrate from Next
descricao: The three steps of the migrate codemod, what changes in the model and the file conventions.
---

For App Router projects, `migrate` proposes changes to imports and routes. Preview the diff first. After applying, read `MIGRACAO.md` and test access and write flows.

The biggest change is where data lives. A page that fetched data like this:

```tsx app/blog/[slug]/page.tsx (Next)
export default async function Post({ params }) {
  const { slug } = await params;
  const post = await getPost(slug);
  return <h1>{post.title}</h1>;
}
```

now receives the data ready. The loader lives in `page.server.ts`, a file the browser never imports:

:::abas
```tsx app/blog/[slug]/page.tsx
export default function Post({ data }) {
  return <h1>{data.post.title}</h1>;
}
```
```ts app/blog/[slug]/page.server.ts
export async function loader({ params }) {
  const post = await getPost(params.slug);
  return { post };
}
```
:::

The codemod makes this change by itself on most pages. If you'd rather keep `async` pages, use `--rsc`: they become [Server Components](rsc), which are opt-in in Oxact.

## In three steps

1. Prepare the [clone](instalacao) and build its packages. From the Oxact root, point to a Next.js app in a sibling directory.
2. Preview the diff and review outstanding work. Tools can read the per-file report with `--json`.
3. Use `--out` to create a new directory outside the source. Review `MIGRACAO.md` and the changes. Install with pnpm when using `--link`.

```bash
$ oxact migrate ../next-app --link "$PWD"
$ oxact migrate ../next-app --link "$PWD" --out ../pilot
```

Standard migration supports `--write` in place and `--rsc` for the entire app. `--dry-run` prevents writes even with `--out`. Blockers require review. Check the [CLI flags](cli).

## Recipe for a private route

The SSR pilot used a page with `await owner()`, a text list and a single-column SQLite query per user. The migration produced a session-aware loader, an authentication policy and a synchronous page. Actions came from a reviewed adapter. Use Bash to try code generation with the fixture in the clone.

```bash
ROOT="$PWD"
P="$ROOT/tests/fixtures/migrate-sqlite"
OUT=$(mktemp -d)
oxact migrate "$P/next" --recipe "$P/recipe.json" --link "$ROOT" --json
oxact migrate "$P/next" --recipe "$P/recipe.json" --link "$ROOT" --out "$OUT/piloto"
```

Applying a recipe requires `--out` and rejects `--write` and `--rsc`. Review `recipe.json` and `actions.ts` first. Hashes detect changes to reviewed files. You remain responsible for code provenance, permissions, passwords, schema and database setup. The CLI does not migrate data.

Test two accounts in separate sessions. Create a note per account, navigate, sign out and restart the app. Check the permitted content in the HTML and verify private responses are never reused across accounts. The pilot covered this specific flow.

## What the codemod does

| In Next | Becomes |
|---|---|
| `import Link from "next/link"` and the other `next/*` | The native API when it is the same (`usePathname` from `@oxact/client`, `headers` from `@oxact/server/headers`); otherwise the `@oxact/next/*` layer |
| `Inter({ subsets })` from `next/font/google`, `localFont` from `next/font/local` | `googleFont("Inter", {...})` and `localFont({...})` from `@oxact/client/font` |
| `next.config.(js\|mjs\|ts)` | `oxact.config.ts` (rules applied in Rust), `env` in `nextCompat()` and `output` in the build script |
| `middleware.ts` (or the root `proxy.ts`) | `app/proxy.ts`, with `export function proxy` and the relative imports fixed |
| `generateStaticParams`, `generateMetadata`, `dynamic`, `dynamicParams` in `page.tsx` | `page.server.ts` (the browser never imports that file) |
| `export const revalidate = 60` | `export const cache = { revalidate: 60 }` in `page.server.ts` (ISR in Rust) |
| An `async` page that fetches data | a `loader` in `page.server.ts`; the page gets the data as `data` |
| `"use cache"` in an `async` function or a component | stays: it is native ([`"use cache"`](cache#use-cache)); `cacheLife`/`cacheTag` move to `@oxact/server/cache`. At the top of the file, in an inner function, `"use cache: private"` or reading `cookies()` inside: manual edit (a build error here) |
| `export const experimental_ppr = true` | `export const ppr = true` in `page.server.ts` ([PPR](ppr)); in RSC mode, PPR is a build error (manual edit) |
| `template.tsx` without a `layout.tsx` in the folder | `layout.tsx` |
| `@slot` without `default.tsx` | the missing `default.tsx` (required, as in Next 16) |
| `app/[lang]` + an `Accept-Language` middleware, or `i18n` in `next.config` | `i18n` in `oxact.config.ts` (negotiated in Rust); a middleware that only negotiated goes away |
| `app/favicon.ico`, `app/icon.png`, `opengraph-image.png` | `public/` (icons need the tag in `metadata`) |
| `package.json` | `dev/build/start` scripts, without `next` and `eslint-config-next`, with `@oxact/*`, `vite` and `@vitejs/plugin-react` |
| `tsconfig.json`, `next-env.d.ts` | without the `next` plugin; `oxact-env.d.ts` and the typed routes (`.oxact/*.d.ts`) |
| (nothing) | `vite.config.ts` with `nextCompat()`, `react()`, `oxact()` and the tsconfig `paths` (`@/*`) |

A page that fetches data on the server:

:::abas
```tsx app/blog/[slug]/page.tsx (Next)
import { notFound } from "next/navigation";
import { getPost } from "@/lib/posts";

export default async function PostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  return <h1>{post.titulo}</h1>;
}
```
```tsx app/blog/[slug]/page.tsx (Oxact)
import type { Data } from "./page.server";

export default function PostPage({ data }: { data: Data }) {
  const { post } = data;
  return <h1>{post.titulo}</h1>;
}
```
```ts app/blog/[slug]/page.server.ts (Oxact)
import type { LoaderArgs } from "@oxact/client";
import { notFound } from "@oxact/client";
import { nextPageProps } from "@oxact/next/page";
import { getPost } from "@/lib/posts";

export async function loader(args: LoaderArgs) {
  const { params } = nextPageProps(args);
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  return { post };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```
:::

The loader is the same code that was in the page. The data reaches the page as JSON: a `Date` becomes a string, and `Map`, `Set` and classes do not survive.

## What changes in the model

- **Server Components.** By default Oxact does SSR with hydration: pages and components run on the server and in the browser. `async` components do not work in this mode; the codemod turns the `async` page into a loader and reports the others (`async` layouts and components) as manual edits. With `--rsc`, the codemod keeps `async` pages as they are and writes `rsc: true` into `oxact.config.ts` (see [Server Components](rsc)). In RSC mode, fonts arrive through the route's CSS, still without `<link rel="preload">`.
- **`"use client"`** still applies: it only marks what goes to the browser in RSC mode; in SSR it changes nothing.
- **Caching.** `fetch` has no implicit cache (`next: { revalidate, tags }` is ignored and the report points to it). Page caching is `cache` in `page.server.ts`; fragment caching, `<Cached>`; data caching, `cache.wrap`. `revalidateTag(tag, "max")` invalidates immediately (the profile is ignored). See [Cache and ISR](cache).
- **`process.env` on the server** does not exist at runtime. `NEXT_PUBLIC_*` and the `next.config` `env` are replaced at build time by `nextCompat()`, as in Next. Other variables show up in the report.
- **Proxy.** `app/proxy.ts` does not run for static files (`/assets`, `public/`). The matcher runs in Rust, without lookahead: the classic `/((?!api|_next/static|...).*)` becomes a JS check at the start of the proxy, with the same meaning.
- **`params` and `searchParams`.** Oxact passes `params` as an object and `searchParams` as a `URLSearchParams`. The codemod wraps the props of the page, the layout, `generateMetadata` and the loader with `nextPageProps()` (from `@oxact/next/page`): both become already-resolved promises that are also the objects themselves, so `await params`, `use(searchParams)` and `params.slug` (Next 14) all work.
- **`cookies().set()`** only works in route handlers and the proxy (Next also allows Server Actions).
- **Pages without interactivity** ship no JS at all (`autoHydrate`): that is expected, not a hydration failure.
- **`Link` and i18n.** The `next/link` `Link` uses the `href` as written, as in the App Router (`/${lang}/about`); with the `locale` prop, it gets the prefix. The native `Link` fills in the page's locale on its own.

## The `next/*` layer and `nextCompat()`

The `@oxact/next` package has one module per `next/*` (`@oxact/next/link`, `/navigation`, `/image`...) and the `nextCompat()` Vite plugin:

```ts vite.config.ts
import { nextCompat } from "@oxact/next/vite";
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [nextCompat({ env: { SITE_NAME: "My site" } }), react(), oxact()],
  resolve: { tsconfigPaths: true },
});
```

- **It resolves `next/*` to the layer**, also inside dependencies (`next-themes`, `@vercel/analytics/next`...), which the codemod does not rewrite. That is why it is a package with a plugin, not just a codemod: what lives in `node_modules` keeps importing `next/navigation`.
- **It fails the build** on what is not supported, with the file, the line and a suggestion: `next/og`, `next/head`, `next/router`, `useServerInsertedHTML`...
- **It converts `next/font`** into `googleFont`/`localFont` at build time, for apps that have not gone through the codemod.
- **It replaces `process.env.NEXT_PUBLIC_*`** and `env` at build time; `import.meta.env.NEXT_PUBLIC_*` works too.
- **`server-only`** becomes an empty module on the server and an error in the browser bundle (in Oxact `page.tsx` also goes to the browser: data access belongs in `page.server.ts`).

The plugin lives outside `@oxact/vite`: apps that do not come from Next pay nothing for it.

## File conventions

| In Next | In Oxact |
|---|---|
| `layout`, `page`, `loading`, `error`, `not-found`, `global-error`, `route` | the same |
| `forbidden.tsx`, `unauthorized.tsx` | the same (no `authInterrupts` flag) |
| `template.tsx` | becomes `layout.tsx` if the folder has none (it does not remount on navigation); with both, a manual edit |
| `@slot`, `default.tsx`, `(.)`, `(..)`, `(..)(..)`, `(...)` | the same ([parallel routes](rotas-paralelas)); the codemod creates any missing `default.tsx`. Interception only inside a slot; in RSC mode the link opens the full page |
| `middleware.ts` / root `proxy.ts` | `app/proxy.ts` |
| `generateMetadata`, `generateStaticParams`, `revalidate`, `dynamic` in `page.tsx` | in `page.server.ts` (the codemod moves them); `revalidate` becomes `cache` |
| `revalidate`/`dynamic` in `layout.tsx` | per page in Oxact: manual edit |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | the same, at the root of `app/` |
| `favicon.ico`, `icon.png`, `opengraph-image.png` | in `public/`; icons and the OG image need an entry in `metadata` |
| `opengraph-image.tsx`, `icon.tsx` (generated) | not supported: render the image at build time |
| `instrumentation.ts` | manual edit (native OpenTelemetry, configured through variables) |
| `pages/` | not supported (App Router only) |

## `next.config` → `oxact.config.ts`

The codemod evaluates `next.config` the way Next does (the function gets the phase, `redirects()` may be async) and writes the result:

| Next field | In Oxact |
|---|---|
| `redirects`, `rewrites`, `headers` | the same in `oxact.config.ts`, applied in Rust; a rewrite outside the app (reverse proxy) becomes a manual edit |
| `images.remotePatterns`, `deviceSizes`, `imageSizes`, `formats`, `qualities`, `minimumCacheTTL`, `unoptimized` | the same under `images`; `images.domains` becomes `remotePatterns` |
| `trailingSlash` | the same |
| `env` | `nextCompat({ env })` in `vite.config.ts` |
| `output: "standalone"` | `npm run build:binary` (one executable with everything) |
| `output: "export"` | `npm run build -- --static out` |
| `compress: false` | `server: { compression: false }` |
| `i18n` (Pages Router) | `i18n` in `oxact.config.ts`, with `cookie: "NEXT_LOCALE"`; the pages move to `app/[lang]/` (manual edit) |
| `basePath` | not supported: blocker |
| `poweredByHeader`, `reactStrictMode`, `typedRoutes`, `experimental`, `webpack`... | ignored, with the reason in the report |

Unknown fields become warnings, never errors.

## i18n: `[lang]`, middleware and `NEXT_LOCALE`

In the App Router, Next's i18n is an `app/[lang]` folder plus a middleware that reads `Accept-Language` (and the `NEXT_LOCALE` cookie) and redirects to `/<locale>/...`. In Oxact that is the `i18n` of [`oxact.config.ts`](i18n), done in Rust before the proxy. The codemod:

- finds `app/[lang]` (or `[locale]`, which becomes `param: "locale"`) and the `locales`/`defaultLocale` in the middleware or in the file it imports (the `i18n-config.ts` of Vercel's example);
- writes `i18n` with `prefixDefault: true`: in the middleware pattern every path has the prefix, including the default language's;
- **removes the middleware** when it only negotiated the language, with a note in the report. If it does more (auth, headers), it stays as `app/proxy.ts`, and the language part stops running (the path already arrives with the locale);
- rewrites stay as they are: a path with no route that an `afterFiles` or `fallback` rewrite serves goes on without the locale prefix (i18n only sends to `/<locale>/...` what belongs to `[lang]` or what nothing serves).

**`NEXT_LOCALE`.** Oxact keeps the preference in the `OXACT_LOCALE` cookie. So users keep their choice, the codemod writes `i18n.cookie: "NEXT_LOCALE"` whenever the app used that cookie (and always for Pages Router `i18n`, which read it on its own). Code that sets the cookie (a route handler, an action) stays the same.

## The table for each API

The status of each `next/*` API (compatible, with differences or not supported) is in [Next APIs](next-api). Look it up when the build points at a symbol.

## A real migration

The `tests/migrate/run.mjs` test (in CI) migrates two apps (the first in both modes) and checks the pages in the browser:

| App | Files changed | Codemod | Build | Manual edits |
|---|---|---|---|---|
| `tests/migrate/next-blog` (Next 16.4: App Router, `Link`, `useRouter`, `next/image`, `next/font`, route handler, middleware, metadata, `generateStaticParams`, `next/dynamic`, `next/script`, `unstable_cache`, `@modal/(.)foto/[id]`, `[lang]` with a language middleware) | 33 | 0.04 s | 5.7 s | 1 (the `next lint` script) |
| the same, with `--rsc` (`async` pages as Server Components) | 31 | 0.03 s | 5.2 s | 1 |
| `benchmarks/next-app` (the benchmark app) | 11 | 0.02 s | 2.5 s | 0 |

Build with the debug binary and a warm font cache. After the migration, the test checks: each page's loader, `generateMetadata` with `title.template`, the 404 from `not-found.tsx`, the proxy redirect (former middleware), the config redirects and rewrites, the route handler with `NextResponse.cookies`, `sitemap.xml` and `robots.txt`, client navigation through `Link` and `useRouter().push`, `next/dynamic` with `ssr: false`, the inline `next/script` (run once), the photo opened in `@modal` and closed by going back (in RSC, the full page), the language redirect from `Accept-Language` and the `NEXT_LOCALE` cookie, and the Google font applied, with no console errors and no CSP violations. Finally, the layout and the search box go back to importing `next/*` directly, and the build with only `nextCompat()` goes through the same checks.

## Out of scope

- **Pages Router** (`pages/`, `next/router`, `next/head`, `getServerSideProps`).
- **Interception in RSC mode**, `@slot` inside `@slot` and `route.ts` in a slot ([parallel routes](rotas-paralelas)).
- **`basePath`** in `next.config`, and the pages of Pages Router `i18n` (they must move to `app/[lang]`).
- **Generated OG images** (`next/og`, `opengraph-image.tsx`).
- **Runtime CSS-in-JS** (styled-components, Emotion: they depend on `useServerInsertedHTML`).
- **The `cacheComponents` flag**: `"use cache"` is native with no flag, and PPR is per page (`ppr = true`); `"use cache"` at the top of a file and `"use cache: private"` do not exist.
- **`userAgent()`**, and `geo` and `ip` on `NextRequest`.
