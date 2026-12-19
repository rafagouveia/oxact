---
titulo: Server Components (opt-in)
descricao: React Server Components in the server → client direction only, with rsc true. Only what is "use client" reaches the browser; actions stay as JSON validated in Rust.
---

Oxact's default mode is SSR: the page runs on the server and in the browser, and data comes from the loader. Server Components are a whole-app mode, off until you opt in.

With it on, layouts and pages run only on the server. The browser downloads JavaScript only for files with `"use client"`. A page without any of them ships no JS.

Actions don't change: they're still JSON, and Rust checks origin, session, permission, rate limit and shape before your code runs.

## Turn it on

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  rsc: true,
});
```

Or in the plugin: `oxact({ rsc: true })` (it wins over the config). The flag applies to the whole app; without it, nothing from this mode enters the bundle. Without a cache, rendering the page costs more CPU than SSR: see the numbers in [Benchmarks](benchmarks).

`npm run build`, `npm start`, the single executable and `npm run dev`
all work the same way. In the build, both module graphs (the Server Components
one, with the `react-server` condition, and the SSR one) become a single file,
in the same V8 snapshot.

## Server and Client Components

Every file in `app/` is a Server Component unless it starts with
`"use client"`. Server Components can be `async` and fetch data directly; they
have no state, effects or handlers.

:::abas
```tsx app/page.tsx
import { Suspense } from "react";
import { Counter } from "./_components/counter";

async function List() {
  const items = await db.query("select name from products");
  return <ul>{items.map((i) => <li key={i.name}>{i.name}</li>)}</ul>;
}

export default async function Page() {
  return (
    <main>
      <Counter />
      <Suspense fallback={<p>loading…</p>}>
        <List />
      </Suspense>
    </main>
  );
}
```
```tsx app/_components/counter.tsx
"use client";

import { useState } from "react";

export function Counter() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
```
:::

Only `Counter` reaches the browser. `List` and the page arrive finished: HTML
for the first load and Flight (React's format) for hydration, inlined in the
HTML itself, with no second request.

Props of a Client Component go through Flight: JSON values, `Date`, `Map`,
`Set`, React elements and promises. Functions don't (actions neither: the
Client Component imports the action directly, see below).

:::nota Pages without JS
A page with no Client Component on its path (layouts included) ships without
the React runtime and without the inline Flight. `Link` is a Client Component:
a layout with `<Link>` makes its pages ship JS, for client-side navigation.
:::

## What `@oxact/client` gives you

In a Server Component, `@oxact/client` resolves to its own version:

| API | In Server Components |
|---|---|
| `notFound()`, `redirect()`, `forbidden()`, `unauthorized()` | Work directly. |
| `Link`, `Script` | Client Components (use them as usual). |
| `useRouter`, `usePathname`, `useParams`, `useSearchParams`, `useSession`, `useNonce` | Only inside Client Components. |
| `<Image>` | No JS: the same `<img>` with `srcset`; the `priority` preload goes as a React hint. With `placeholder="blur"` it becomes a Client Component (the placeholder goes away when the image loads). |
| `googleFont`, `localFont` | Same as always. |
| `<Cached>` | Server-only subtrees (see below). |
| `headers()`, `cookies()` | `@oxact/server/headers`, also in `async` Server Components. Reading them makes the page dynamic. |

## Loaders, metadata and status

`page.server.ts` still applies. The `loader` runs before Flight: the status
(404, 401/403) and redirects go out before the first byte, and ISR knows about
the page. `metadata`, `generateMetadata` and `viewport` work as in SSR.

```ts app/article/[id]/page.server.ts
import { notFound, redirect, type LoaderArgs } from "@oxact/client";

export async function loader({ params }: LoaderArgs) {
  const article = await find(String(params.id));
  if (!article) notFound();
  if (article.moved) redirect(article.moved);
  return article;
}
```

The page gets the result in `data`, as before.

### Signals inside a Server Component

| Where | What happens |
|---|---|
| In the `loader` | 404/redirect/401/403 before the first byte. |
| In a Server Component outside `<Suspense>` | The same: the status hasn't been sent yet. |
| In a Server Component inside `<Suspense>` (or a `loading.tsx`) | The status (200) is already out: the browser shows `not-found`, `forbidden` or `unauthorized` in place of that part, and `redirect` becomes a client-side navigation. Without JS on the page, that part keeps its fallback. |

## `error.tsx` and `loading.tsx`

`loading.tsx` is a Server Component: it becomes the route's `<Suspense>`
fallback. `error.tsx` needs `"use client"` (`reset` runs in the browser).
Without the directive it still shows the server error (500), but it doesn't
handle errors in the browser, and dev warns about it.

An `error.tsx` makes the pages below it ship the client runtime.

## Navigation

With JS on the page, `Link` and `useRouter()` fetch the next route's Flight from
`GET /_oxact/rsc/<path>`. The request goes through the config `redirects`,
`proxy.ts` and policies, like the page itself:

- redirect: the router follows it on the client;
- a denying policy (401/403): the special page;
- a rewrite or a proxy response: a real navigation.

After an action, the current route is fetched again (the same `refresh()`).

## Actions

`"use server"` keeps the usual model (see [Server actions](actions)): the
module becomes stubs that `POST` JSON to `/_oxact/action/<id>`, and Rust
checks CSRF, session, policy, rate limit and the schema before any JS.

```tsx app/_components/like.tsx
"use client";

import { like } from "../actions";

export function Like() {
  return <button onClick={() => like({ count: 1 })}>like</button>;
}
```

:::aviso There are no Server Functions in Flight
`"use server"` inside a function (Next's inline action) is a build error, and
Next's no-JS form (`$ACTION_ID`) is not accepted. The server has no Flight
decoder: `decodeReply`, `decodeAction` and `decodeFormState` are replaced by
stubs at build time, and the build fails if their code is left over.
:::

### Forms without JS

`<form action={myAction}>` inside a Client Component works without
JavaScript, as in SSR (see [Forms](actions#formularios)): the browser posts the form to
the page, Rust recognizes the `$ACTION_ID_` of a known action, runs the gate
(origin, session, policy, rate limit, upload) and answers 303 or renders the
page again with the `useActionState` state. The server reads no Flight in any
of those steps. In a Server Component the action can't be passed as a prop:
keep the form in a Client Component.

## Cache

- **ISR** (`export const cache`) stores the HTML and the navigation payload with the same tags; `revalidateTag` invalidates both. See [Cache](cache#isr).
- **SSG** prerenders both at build time. With `--static`, client-side navigation reloads the page. See [Static pages](ssg).
- **`<Cached>`** doesn't accept a Client Component inside: in dev it's an error; in production that part is served uncached, with a warning.

## Security

The server doesn't accept the Server Components payload (Flight) from the browser: RSC here is **server → client only** (`docs/adr/0014-react-server-components.md`). Reading that payload is where Next's remote code execution bugs were (React2Shell, GHSA-xqc2).

| Request | Response |
|---|---|
| `PUT`/`DELETE`/`PATCH` to a page | 405, before any JS |
| A `POST` to a page that isn't an action form (`text/x-component`, a form without `$ACTION_ID_` or with `$ACTION_REF_`) | 405, without reading the rest of the body |
| `POST` to `/_oxact/rsc/...` | 405 |
| An action with `text/x-component` or `multipart/form-data` | 415 |
| `GET /_oxact/rsc/...` without the router header | 400 |

Flight's `content-type` (`text/x-component`) is decided by Rust. The inline
Flight carries the CSP nonce.

## Dev

`npm run dev` runs both graphs in the same isolate. Editing a Server
Component updates the page without reloading and without losing Client
Component state; editing a Client Component goes through Fast Refresh.

## Limits

- The mode covers the whole app; RSC and SSR routes can't be mixed.
- Parallel routes (`@slot`) work, but without interception (`(.)`) and without
  slot memory during navigation: the link opens the full page and a slot
  without a page goes back to its `default` ([parallel routes](rotas-paralelas#in-rsc-mode)).
- No automatic font preload, no capped inline CSS and no `priority` image in the
  `Link` header (the hints go through React, in the `<head>`).
- Binary Flight rows (typed arrays, `Blob`) don't go in the inline payload.
- Check the [potential budget](so-o-necessario) and inspect the rendered route in the network panel.
- The Node-free build (ADR-0010) has no RSC mode.
- It costs CPU: producing Flight plus HTML is more expensive than SSR,
  especially on content-heavy pages. Use caching for those. The numbers are in
  [Benchmarks](benchmarks).

## Navigation and actions

The client reuses prefetches for less than 10 seconds. A new prefetch clears the map when it already holds 16 entries. This does not cancel transfers in progress. A successful action discards prefetches and requests the route again or follows a redirect. This can add a request.

In the production `examples/rsc` app, open `/filtro`. Tab to the filter, type “uva” and check for “1 de 3” in `role="status"`. Press Enter on “Limpar filtro” and verify all three items return without a reload. Compare JS with `/estatica`.
