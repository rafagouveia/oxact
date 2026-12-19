---
titulo: Performance
descricao: How to pick the right cache, what to check before going to production, and how to measure.
---

On this page you'll pick a caching strategy for each page, review your app against a short checklist and measure the result. The framework is already fast without tuning; the items below keep you from wasting that.

## Which cache to use

<div data-widget="qual-cache"></div>

In short:

- **Is the page the same for every visitor who isn't signed in?** Use ISR. It will be served by Rust without touching V8.
- **Does the page depend on the user, but has a heavy part that is the same for everyone?** Put that part in `<Cached>`.
- **Is the expensive bit a query or an API call used on several pages?** Use `cache.wrap` in the loader.
- **Does it change on every request and is it cheap?** Don't cache it.

Details on each one in [Cache and ISR](cache).

## Checklist

### Content pages without JS

Pages without interaction (marketing, pricing, terms) don't need to hydrate. The build detects them on its own and ships them with HTML and CSS only: no JS is downloaded and links become regular browser navigation (see [Only what's needed](so-o-necessario)). To force it either way, export `hydrate`:

```ts app/(marketing)/precos/page.server.ts
export const hydrate = false;
```

In `npm run dev` this option is ignored, so HMR keeps working.

### ISR wherever possible

Public lists, product pages, dashboards seen by visitors: any page that can tolerate a few seconds of delay. Combine a generous `revalidate` with `revalidateTag` in your actions, and the page stays up to date without rendering on every request.

```ts app/page.server.ts
export const cache: PageCache = { revalidate: 300, tags: ["estoque"] };
```

### `<Cached>` on pages for signed-in users

ISR doesn't apply to requests with a session. On those pages, look for the heaviest part that doesn't depend on the user (a table, a catalog, a long text rendered from Markdown) and wrap it in `<Cached>` with an `id` that identifies the content.

### Lean loaders

- Run independent queries in parallel with `Promise.all`.
- Select only the columns the page shows and use `limit`. Everything the loader returns goes into the HTML and into every navigation.
- Index the columns used in `where` and `order by`.

```ts app/page.server.ts
export async function loader() {
  const [resumo, recentes] = await Promise.all([
    db.query("select count(*) as produtos, coalesce(sum(quantidade), 0) as unidades from produtos"),
    db.query("select id, nome, quantidade from produtos order by atualizado_em desc limit 8"),
  ]);
  return { resumo: resumo[0], recentes };
}
```

```ts app/_db/index.ts
// Run by prepararBanco() on the first request (see Data and database).
const TABELAS = [
  "create table if not exists produtos (id integer primary key, nome text not null, quantidade integer not null, atualizado_em text not null)",
  "create index if not exists produtos_atualizado on produtos (atualizado_em)",
];
```

### Little work in the render

The render runs on every uncached request and occupies the thread that also serves HTTP.

- Create `Intl` formatters once, at module level, not inside the component. They work in the snapshot.
- Sort, group and filter in the database, not in JS on every render.
- Avoid huge lists: paginate. In the benchmark, the page with a 300-row table serves about 35× fewer requests than an almost empty page (see [Benchmarks](benchmarks)).

```ts app/_lib/formato.ts
const moeda = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
export const reais = (centavos: number) => moeda.format(centavos / 100);
```

### Number of isolates

By default, the server creates one isolate per available core. `OXACT_WORKERS` (or `--workers`) changes that:

```bash
$ env OXACT_WORKERS=4 ./meu-app
```

Lower it when other processes share the machine (the database, for example) or when memory is tight: each isolate has its own heap, of up to 512 MiB.

## Measuring

### Check the cache

In production, every page carries `x-oxact-cache`:

```bash
$ curl -sI http://127.0.0.1:3000/ | grep -i "x-oxact-cache"
x-oxact-cache: MISS
$ curl -sI http://127.0.0.1:3000/ | grep -i "x-oxact-cache"
x-oxact-cache: HIT
```

An ISR page that stays on `MISS` usually has one of these causes: the request carries the `rr_session` cookie, the response isn't a 200, or the server is running `npm run dev`.

### Load testing

Always measure the production build, never `npm run dev`. With [oha](https://github.com/hatoo/oha) or [wrk](https://github.com/wg/wrk):

```bash
$ oha -z 10s -c 64 http://127.0.0.1:3000/tarefas
$ wrk -t4 -c64 -d10s http://127.0.0.1:3000/tarefas
```

For the number to mean something:

- **Warm up first.** The first request to an ISR page renders it; discard the first few seconds.
- **Separate the CPUs.** A load generator on the same machine competes with the server for cores. On Linux, pin each one with `taskset` (for example, `taskset -c 0-3 ./meu-app` and `taskset -c 4-7 oha …`).
- **No cookie by default.** To measure pages for signed-in users, pass the cookie (`oha -H "cookie: rr_session=…"`) and remember that ISR doesn't apply there.
- **Compression matters.** The server only compresses when the request asks for it: send `-H "accept-encoding: br"` to measure like a browser. Static files and ISR pages go out precompressed (zero cost per request). Rendered pages are compressed on the fly: on the benchmark's heavy page, brotli q4 adds ~0.3 ms of CPU and shrinks the HTML from 78 KB to 3.6 KB; zstd adds ~0.07 ms and leaves 4.8 KB. On loopback that shows up as ~20% fewer req/s; on a real network, the gain is a 20× smaller transfer. With a CDN that already compresses, use `--compression off`. Details in `docs/BENCHMARKS.md#compressão-do-html-dinâmico`.
- **Repeat.** Other programs on the machine shift the result by up to ±10%; use the median of a few runs.

### Core Web Vitals in the browser

`useReportWebVitals` measures LCP, INP, CLS, FCP and TTFB for the people using the site, with no dependencies:

```tsx app/_components/vitals.tsx
import { useReportWebVitals } from "@oxact/client";

export function Vitals() {
  // Each metric goes with navigator.sendBeacon (JSON, text/plain) to your endpoint.
  useReportWebVitals({ endpoint: "/api/vitals" });
  return null;
}
```

Or get each metric in a function: `useReportWebVitals((metric) => console.log(metric.name, metric.value, metric.rating))`. Each one arrives once, with the final value: LCP on the first interaction, CLS and INP when the page is hidden. The `rating` (`good`, `needs-improvement`, `poor`) follows Google's thresholds. The endpoint can be a [route handler](route-handlers) (the `hello` example has one in `app/api/vitals/route.ts`).

## Server Components

With [`rsc: true`](rsc), producing the page costs more CPU than SSR: 6–8× per request without cache, on the benchmark pages ([numbers](benchmarks)).

- Content pages that rarely change: ISR (`export const cache`). Cached, RSC mode is served by Rust just like SSR.
- RSC's gain is in the browser: less JS (only the `"use client"` parts) and no hydration of Server Components. A page without Client Components ships no JS at all.
- If the server is the bottleneck and the app doesn't need `"use client"` libraries, the default SSR is still the fastest path.

## Cost of observability

With telemetry off, the cost is within noise. With it on, OpenTelemetry adds a few microseconds per request, which matters on a light or cached page and disappears on a page that really renders. The numbers are in [Benchmarks](benchmarks); the setup, in [Observability](observabilidade).

## Numbers

The project's measurements (against Next, React Router, Node and Bun), the method and where Oxact loses are in [Benchmarks](benchmarks). To reproduce them, the repository has `benchmarks/run.sh`.
