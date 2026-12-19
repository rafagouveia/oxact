---
titulo: Debugging
descricao: Where the logs are, what each error means, and how to measure a page with curl and with the browser.
---

This page helps you find the cause of a problem: where to look at the logs, what each HTTP status means, why the build or hydration fails, and how to check whether a page came from the cache.

## Search by symptom

Type the symptom or the HTTP status you're seeing.

<div data-widget="sintomas"></div>

## Logs

Everything goes to the process's terminal: in dev, the `npm run dev` terminal; in production, the executable's output (`journalctl` under systemd, `docker logs` in a container). There is no log file.

There are two kinds of lines:

- **Server logs** (Rust), with time, level and source:

  ```text
  2026-11-20T11:56:56.655Z  INFO oxact_server::prod: isolates iniciados snapshot=true ms=12
  2026-11-20T11:56:56.658Z  WARN oxact_server: OXACT_SECRET não definido: sessões não sobrevivem a um restart
  2026-11-20T11:56:56.658Z  INFO oxact_server::inline_http: ouvindo em http://127.0.0.1:3000 (HTTP na thread de cada isolate) isolates=2
  ```

- **`console.log` and `console.error` from server code** (loaders, actions, components during SSR), printed as is. Render errors show up here with their stack trace.

`RUST_LOG` controls the server logs. The default is `info`:

```bash
$ RUST_LOG=debug oxact start                  # everything, including each isolate starting and stopping
$ RUST_LOG=warn ./app                              # warnings and errors only
$ RUST_LOG=info,oxact_runtime=debug ./app      # debug for the JS runtime only
```

For logs without colors (to a file or a collector), set `NO_COLOR=1`.

### Common messages

The server prints its messages in Portuguese. This table gives the meaning of each one.

| Log message | What it means |
|---|---|
| `OXACT_SECRET não definido: sessões não sobrevivem a um restart` | The secret is missing; sessions use a random key. See [Configuration](configuracao). |
| `falha no SSR` | The render failed before the HTML went out. The response was a `500`. |
| `erro durante o streaming do SSR` | The render failed after the first byte. The connection is closed and the page is left incomplete. |
| `status/headers definidos depois do primeiro byte: ignorados` | A status or header arrived too late; the `200` status had already been sent. |
| `JS preso sem devolver o controle: isolate interrompido` | Synchronous JS ran for more than 5 s straight. |
| `limite de heap atingido: isolate interrompido` | The isolate went over 512 MiB of memory. |
| `recriando isolate` | After an interruption, the isolate starts again from the snapshot. |
| `action app/…/actions.ts#nome falhou:` | The action threw an error that isn't an `ActionError`. The client gets a `500` with `{ "code": "internal" }`; the stack trace follows right below. |
| `action falhou` / `loader falhou` | The call into the isolate failed before reaching your code or in the middle of it (e.g. the isolate was interrupted). |
| `ISR: regeneração falhou; a versão velha continua` | The cached page couldn't be regenerated; the previous version stays up. |
| `flags do V8 não reconhecidas` | Some item in `OXACT_V8_FLAGS` doesn't exist. |
| `unhandled promise rejection:` | A promise rejected without a `catch`. The isolate keeps working. |
| `o Vite encerrou` | Dev only: the Vite process exited. See its error right above. |

## SSR errors

An error while rendering a page never shows details to the user:

- **Error in the page, a layout or the `loader`:** status `500` with a generic page ("Algo deu errado.", "Something went wrong."). The stack trace goes to the log.
- **Error inside a `Suspense` (`loading.tsx`):** the HTML has already gone out with `200`. React sends the fallback and tries to render that part in the browser; there, the folder's `error.tsx` shows the error.
- **Runtime failure before the HTML** (isolate interrupted, timeout): status `500` with the text `Internal Server Error`, and the cause in the log as `falha no SSR`.

`error.tsx` only acts in the browser. On the server, the error becomes the `500` above.

In production the bundle is minified, so the stack trace points to positions in the bundle (`oxact:server:150:24474`). To see function and file names, reproduce the error in `npm run dev`.

## Dev and production

Some things only happen in one of the modes:

| | `npm run dev` | Production |
|---|---|---|
| Isolates | 1 | one per core (`OXACT_WORKERS`) |
| ISR and `<Cached>` | off: every page is rendered | on |
| `x-oxact-cache` header | not present | `HIT`, `STALE` or `MISS` |
| Session cookie | without `Secure` | with `Secure` (except with `--insecure-cookies`) |
| Client files | served by Vite | in memory, with brotli and gzip |
| Server bundle | separate modules, coming from Vite | one minified file, loaded from the snapshot |
| V8 snapshot | doesn't exist | generated at build time |

If something works in dev and fails in production, the usual suspects are: module-level code that touches the database or the network (breaks the snapshot), a page that started coming from the cache (ISR), and `Secure` cookies over HTTP without TLS.

## Build and snapshot errors

`npm run build` runs Vite and then evaluates the server bundle in a V8 to generate the snapshot. At that point there is no database, cache or network. Module-level code that tries to use them breaks the build:

```text
não foi possível gerar o snapshot do V8 (exit status: …)
```

("could not generate the V8 snapshot".) The JS error appears right above that line. Fix it by moving the access into the `loader`, the action or a function they call:

:::abas
```ts Breaks the build
import { db } from "@oxact/server/db";

// runs when the module is evaluated, during the build
const categorias = await db.query("select * from categorias");

export function loader() {
  return { categorias };
}
```
```ts Works
import { db } from "@oxact/server/db";

export async function loader() {
  return { categorias: await db.query("select * from categorias") };
}
```
:::

`Intl` formatters at module level work: at build time they are created on demand.

Other build errors:

| Message | Cause |
|---|---|
| `Vite não encontrado em …/node_modules/vite/bin/vite.js; rode o install da aplicação` | The dependencies weren't installed. |
| `nenhum runtime JavaScript encontrado: instale o Node 24+ ou o Bun` | There is no `node` or `bun` on the `PATH`. Or point `OXACT_JS_RUNTIME` at one. |
| `vite build falhou` / `vite build --ssr falhou` | A Vite error; its message appears above. |
| `o export "x" de um módulo "use server" precisa ser criado com action()` | A `"use server"` file exports something that isn't `action(...)`. |
| `o input da action precisa ser um schema Zod 4 (ou compatível com JSON Schema)` | The `input` has no `toJSONSchema()`. |
| `o manifest do cliente deve ter exatamente um entry` | `vite.config.ts` changed the client entry. Go back to using only `react()` and `oxact()`. |

## Hydration errors

After SSR, React in the browser rebuilds the tree on top of the received HTML. If the result differs, React warns in the browser console and re-renders that part on the client.

Common causes:

- values that differ between server and browser: `Date.now()`, `Math.random()`, time zone and locale in `toLocaleString()`;
- branches on `typeof window !== "undefined"` that change the HTML;
- invalid HTML, such as a `<div>` inside a `<p>` or an `<a>` inside an `<a>`;
- inside `<Cached>`: content that depends on the session or uses `useId`. The fragment comes from the cache, the same for everyone.

For values that only exist in the browser, render a neutral value on the server and swap it in a `useEffect`. Pages with `export const hydrate = false` in `page.server.ts` don't hydrate and don't have this problem.

## Interrupted isolate

When JS runs for more than 5 s without yielding or goes over 512 MiB of memory, the isolate is interrupted. The requests in progress on it fail with:

```text
o isolate foi interrompido (tempo de CPU ou memória)
```

("the isolate was interrupted (CPU time or memory)".) A page responds `500` and an action responds `500` with `{ "code": "internal" }`. The isolate is recreated from the snapshot right after.

What to look for:

- a long or infinite synchronous loop (processing thousands of rows, sorting large lists in the loader);
- too much data loaded at once (a query without `limit`);
- a cache in a module variable that grows forever.

Move heavy work to the database (filter, paginate, aggregate in SQL) and use [`cache.wrap`](cache) to avoid recomputing.

A render that takes more than 30 s in total is canceled with `tempo da renderização esgotado` ("render timed out"), even without locking up the isolate (for example, while waiting on a slow API).

## Blocked `fetch`

Without the host in `OXACT_ALLOW_NET`, the server's `fetch` rejects with a permission error:

```text
Requires net access to "api.exemplo.com:443", run again with the --allow-net flag
```

The message comes from Deno's permissions component; the right flag here is Oxact's:

```bash
$ env OXACT_ALLOW_NET=api.exemplo.com oxact dev
```

The allowlist applies in dev too.

## V8 flags

`OXACT_V8_FLAGS` passes flags straight to V8, space-separated. It's useful for investigating memory and garbage collection:

```bash
$ env OXACT_V8_FLAGS="--trace-gc" ./app
```

Unknown flags produce the warning `flags do V8 não reconhecidas` and are ignored. Don't use them in production day to day: some make the server much slower.

## Measuring with `curl`

`curl -I` shows only the headers. Send `accept-encoding` to see compression:

```bash
$ curl -sI -H 'accept-encoding: br' http://127.0.0.1:3000/tarefas
HTTP/1.1 200 OK
content-type: text/html; charset=utf-8
vary: cookie
vary: accept-encoding
cache-control: public, max-age=0, s-maxage=30, stale-while-revalidate
x-oxact-cache: HIT
content-encoding: br
content-length: 791
```

Useful headers:

| Header | What it tells you |
|---|---|
| `x-oxact-cache` | `HIT`: came from the page cache. `STALE`: came from the expired cache and a regeneration started. `MISS`: rendered just now. Production only. |
| `cache-control` | `public, … s-maxage=N` on an ISR page; `private, no-cache` on a page for a request with a session; `no-store` on errors and actions. |
| `content-encoding` | `br` or `gzip` on files and cached pages. HTML rendered on the fly goes out uncompressed. |
| `vary: cookie` | Every page: the HTML may change with the session. |

A page with a session never comes from the cache. To test ISR, use `curl` without a cookie or a private window.

To measure timing:

```bash
$ curl -so /dev/null -w 'TTFB %{time_starttransfer}s  total %{time_total}s\n' http://127.0.0.1:3000/
```

## Browser Network panel

In the Network panel of the browser's dev tools:

- the document request shows the same headers as above (`x-oxact-cache`, `cache-control`);
- when navigating between pages with `<Link>`, data arrives through `GET /_oxact/data?url=…`. A `4xx` or `5xx` response there explains a navigation that turned into a full reload;
- each action is a `POST /_oxact/action/<id>`. The response body carries `error.code` and, on `422`, the `issues` list;
- under **Timing**, "Waiting for server response" is the time to first byte. With Suspense, the download continues while the rest of the HTML arrives.

## React DevTools

The React DevTools extension works with Oxact like in any React app: it inspects components, props, state and has the Profiler. Use it in `npm run dev`. In the production build React is minified and component names show up shortened.
