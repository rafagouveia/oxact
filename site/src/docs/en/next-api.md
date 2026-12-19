---
titulo: Next APIs
descricao: The status of each next/* API: compatible, with differences or not supported, and what to use instead.
---

This table says, for each `next/*` API, whether it works the same, with differences or not at all in Oxact, and what to use instead. The migration walkthrough is in [Migrate from Next](migrar-do-next).

Generated from `packages/next/src/compat.ts` (`node scripts/next-compat-table.mjs --write`), the same table the plugin and the codemod use.

| Next API | Status | In Oxact |
|---|---|---|
| `next` (default) | ❌ not supported | Next's custom server (`next()`): use `npm start` or the `build --binary` executable. |
| types from `next`: `Metadata`, `Viewport`, `ResolvingMetadata`, `ResolvingViewport`, `MetadataRoute`, `NextConfig`, ~~`NextPage`~~, ~~`GetServerSideProps`~~, ~~`GetStaticProps`~~, ~~`GetStaticPaths`~~, ~~`NextApiRequest`~~, ~~`NextApiResponse`~~ | ⚠️ with differences | Struck-through types belong to the Pages Router. |
| `next/link` (default) | ⚠️ with differences | `@oxact/next/link`. `href` accepts an object (`{ pathname, query, hash }`) and is used as written (as in the App Router); `locale` adds the i18n prefix; `scroll`, `passHref` and `shallow` are accepted and ignored; `legacyBehavior` passes `href` and `onClick` to the child; `prefetch={null}` or `"auto"` = prefetch on hover (not on viewport). |
| `useLinkStatus` (`next/link`) | ⚠️ with differences | `@oxact/next/link`. `pending` is always `false`: Oxact's navigation does not expose per-link state. |
| types from `next/link`: `LinkProps` | ✅ compatible | — |
| `useRouter` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. `push`/`replace` accept and ignore `{ scroll }`; `forward()` uses the browser history; `prefetch` loads the route's modules and data. |
| `usePathname` (`next/navigation`) | ✅ compatible | `usePathname` from `@oxact/client`. |
| `useSearchParams` (`next/navigation`) | ✅ compatible | `useSearchParams` from `@oxact/client`. Returns a `URLSearchParams` (a superset of `ReadonlyURLSearchParams`). |
| `useParams` (`next/navigation`) | ✅ compatible | `useParams` from `@oxact/client`. |
| `notFound` (`next/navigation`) | ✅ compatible | `notFound` from `@oxact/client`. |
| `forbidden` (`next/navigation`) | ✅ compatible | `forbidden` from `@oxact/client`. With `app/forbidden.tsx` (403). No `authInterrupts` flag needed. |
| `unauthorized` (`next/navigation`) | ✅ compatible | `unauthorized` from `@oxact/client`. With `app/unauthorized.tsx` (401). |
| `redirect` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. 307 on the server and `replace` on the client; the second argument (`RedirectType`) is ignored. |
| `permanentRedirect` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. 308 on the server; `replace` on the client. |
| `RedirectType` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. `push` and `replace`, accepted and ignored by `redirect()`. |
| `ReadonlyURLSearchParams` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. It is the browser's `URLSearchParams`. |
| `useSelectedLayoutSegment` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. Without an argument, the first segment of the pathname (as in the root layout); with a slot name, the one of the URL that slot shows (`null` on `default.tsx`). URL segments, not folder names: `(x)` groups and `(.)` do not show up. In RSC mode, slots are not considered. |
| `useSelectedLayoutSegments` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. Like `useSelectedLayoutSegment`, with every segment (`[]` with the slot on `default.tsx`). |
| `unstable_rethrow` (`next/navigation`) | ⚠️ with differences | `@oxact/next/navigation`. Rethrows `notFound()`, `redirect()`, `forbidden()` and `unauthorized()`. |
| `useServerInsertedHTML` (`next/navigation`) | ❌ not supported | There is no way to inject HTML into the SSR stream. Runtime CSS-in-JS (styled-components, Emotion) is not supported: use CSS Modules, Tailwind or a build-time CSS-in-JS (vanilla-extract, Panda). |
| `headers` (`next/headers`) | ✅ compatible | `headers` from `@oxact/server/headers`. In components, only during SSR; whoever reads it is excluded from ISR. |
| `cookies` (`next/headers`) | ⚠️ with differences | `cookies` from `@oxact/server/headers`. `set`/`delete` only in route handlers and the proxy (Next also allows Server Actions). Oxact's session cookie is never visible. |
| `draftMode` (`next/headers`) | ✅ compatible | `draftMode` from `@oxact/server/headers`. Cookie signed by Rust; the request skips ISR, SSG and `<Cached>`. `enable()`/`disable()` in route handlers and the proxy. |
| `next/image` (default) | ⚠️ with differences | `@oxact/next/image`. Rust optimizer (`/_oxact/image`, AVIF/WebP). `preload` = `priority`; `loader` builds the `src` and skips the optimizer; `onLoadingComplete` becomes `onLoad`; legacy `layout`/`objectFit` are translated. SVG and AVIF inputs are served as-is. |
| `getImageProps` (`next/image`) | ⚠️ with differences | `@oxact/next/image`. Same output as `<Image>` (the `<img>` props and the preload). |
| types from `next/image`: `ImageProps`, `StaticImageData`, `ImageLoader` | ✅ compatible | — |
| `next/legacy/image` | ❌ not supported | Use `next/image` (the current `<Image>`); it translates `layout` and `objectFit`. |
| `next/script` (default) | ⚠️ with differences | `@oxact/next/script`. `src` and inline scripts (`children` or `dangerouslySetInnerHTML`), with the CSP nonce. `worker` (Partytown) becomes `lazyOnload`. Inline `beforeInteractive` runs while the HTML is parsed. |
| types from `next/script`: `ScriptProps` | ✅ compatible | — |
| `next/form` (default) | ✅ compatible | `Form` from `@oxact/client`. GET with client navigation and prefetch; with a server action, it works without JS. |
| types from `next/form`: `FormProps` | ✅ compatible | — |
| `next/font/google` (`Inter`, `Roboto_Mono`…) | ⚠️ with differences | `@oxact/next/font/google`. Converted at build time to `googleFont`: `weight` → `weights`, `style` → `styles`; `axes` is ignored (the whole variable font is used). Options must be literals. |
| `next/font/local` (default) | ⚠️ with differences | `@oxact/next/font/local`. Converted at build time to `localFont`; `declarations` is ignored. Options must be literals. |
| `NextRequest` (`next/server`) | ⚠️ with differences | `@oxact/next/server`. A `Request` with `nextUrl` and `cookies` (the proxy already gets one; in route handlers both are computed on demand). No `geo` or `ip`. |
| `NextResponse` (`next/server`) | ⚠️ with differences | `@oxact/next/server`. `next`, `rewrite`, `redirect` and `json` on top of `Response`; `response.cookies.set()` becomes a `Set-Cookie` validated by Rust. `rewrite` only within the app. |
| `after` (`next/server`) | ✅ compatible | `after` from `@oxact/server/after`. Runs after the last byte of the response, with its own deadline; it does not make the page dynamic. |
| `connection` (`next/server`) | ✅ compatible | `connection` from `@oxact/server/headers`. |
| `userAgent` (`next/server`) | ❌ not supported | Read `(await headers()).get("user-agent")` and use a parser (e.g. `ua-parser-js`). |
| `userAgentFromString` (`next/server`) | ❌ not supported | Use a user agent parser (e.g. `ua-parser-js`). |
| `NextFetchEvent` (`next/server`) | ❌ not supported | The proxy receives only the `request`; for work after the response, use `after()`. |
| `ImageResponse` (`next/server`) | ❌ not supported | Generated OG images are not supported (see `next/og`). |
| types from `next/server`: `NextMiddleware`, `NextProxy`, `MiddlewareConfig`, `ProxyConfig` | ✅ compatible | — |
| `revalidateTag` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. The second argument (`cacheLife` profile) is ignored: it invalidates immediately. |
| `revalidatePath` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. Invalidates the path's ISR pages; `type: "layout"` also invalidates the children. |
| `updateTag` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. Same as `revalidateTag`: the next read fetches again. |
| `refresh` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. No-op: Oxact already reloads the route data after every action. |
| `unstable_cache` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. Becomes `cache.wrap` (Rust cache, shared by the isolates). Arguments are part of the key (they must be JSON); `revalidate: false` = 1 year. |
| `unstable_noStore` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. Same as `connection()`: the page leaves ISR. |
| `cacheLife` (`next/cache`) | ✅ compatible | `cacheLife` from `@oxact/server/cache`. Inside `"use cache"` (native): the same profiles as Next 16, or `{ revalidate, expire }`. |
| `cacheTag` (`next/cache`) | ✅ compatible | `cacheTag` from `@oxact/server/cache`. Inside `"use cache"` (native). |
| `unstable_cacheLife` (`next/cache`) | ✅ compatible | `cacheLife` from `@oxact/server/cache`. The native `cacheLife`. |
| `unstable_cacheTag` (`next/cache`) | ✅ compatible | `cacheTag` from `@oxact/server/cache`. The native `cacheTag`. |
| `unstable_expirePath` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. Same as `revalidatePath`. |
| `unstable_expireTag` (`next/cache`) | ⚠️ with differences | `@oxact/next/cache`. Same as `revalidateTag`. |
| `next/dynamic` (default) | ⚠️ with differences | `@oxact/next/dynamic`. `React.lazy` + `Suspense`, with `loading`; `ssr: false` renders `loading` on the server and the component only in the browser. Chunks are not preloaded in the HTML. |
| `useReportWebVitals` (`next/web-vitals`) | ✅ compatible | `useReportWebVitals` from `@oxact/client`. LCP, INP, CLS, FCP and TTFB. |
| `next/og` | ❌ not supported | Generated OG images (`ImageResponse`, `opengraph-image.tsx`) are not supported: Oxact does not ship satori/resvg in the process. Render the image at build time (a script) and serve it from `public/`, or point `openGraph.images` at a service. |
| `next/head` | ❌ not supported | Pages Router: use `metadata`/`generateMetadata` (or `<title>` and `<meta>` directly in the component, React 19). |
| `next/router` | ❌ not supported | Pages Router: use `useRouter`/`usePathname`/`useSearchParams` from `next/navigation`. |
| `next/document` | ❌ not supported | Pages Router: `<html>` lives in `app/layout.tsx`. |
| `next/app` | ❌ not supported | Pages Router: what all pages share goes in `app/layout.tsx`. |
| `next/error` | ❌ not supported | Pages Router: use `error.tsx`, `not-found.tsx` and `notFound()`. |
| `next/amp` | ❌ not supported | AMP was removed in Next 16 and does not exist in Oxact. |
| `next/config` | ❌ not supported | `publicRuntimeConfig`/`serverRuntimeConfig` do not exist: use `nextCompat()`'s `env` (inlined at build) or read it in a loader. |
| `next/constants` | ❌ not supported | Only used by `next.config`, which becomes `oxact.config.ts`. |
| `next/jest` | ❌ not supported | Use Vitest (the app is already Vite). |
