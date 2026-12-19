---
titulo: Routes
descricao: How the folders in app/ become URLs, route priority, layouts, loading and error states, who can see each route, navigation and metadata.
---

On this page you learn how to create routes with folders, capture parts of the
URL, nest layouts, navigate without reloading and respond with a 404 or a
redirect.

## Conventions

Each folder in `app/` is a URL segment. A folder becomes a route when it has a
`page.tsx`.

| File | Role |
|---|---|
| `page.tsx` | The page. Receives `{ params, searchParams, data }`. |
| `layout.tsx` | Wraps the pages in its folder and subfolders. Receives `{ params, children }`. The root one renders `<html>`. May export `policy`. |
| `page.server.ts` | Server only: `loader`, `cache`, `hydrate`, `policy`, `metadata` and `generateMetadata`. |
| `route.ts` | [Route handler](route-handlers): `GET`, `POST`... with `Request` and `Response`. |
| `loading.tsx` | The folder's Suspense fallback. |
| `error.tsx` | The folder's error boundary, during SSR and in the browser. Receives `{ error, reset }`. |
| `not-found.tsx` | 404 page. Only the root one is used. |
| `forbidden.tsx`, `unauthorized.tsx` | 403 and 401 pages. Only the root ones. |
| `global-error.tsx` | Error when not even the root layout renders. Renders `<html>`. |
| `proxy.ts` | At the root of `app/`: runs before the route ([proxy](proxy)). |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | At the root: `/sitemap.xml`, `/robots.txt` and `/manifest.webmanifest` ([metadata](metadata#sitemap-robots-and-manifest)). |

| Folder | URL | `params` |
|---|---|---|
| `tarefas/` | `/tarefas` | `{}` |
| `tarefas/[id]/` | `/tarefas/42` | `{ id: "42" }` |
| `docs/[...slug]/` | `/docs/a/b` | `{ slug: ["a", "b"] }` |
| `docs/[[...slug]]/` | `/docs` and `/docs/a/b` | `{ slug: [] }` and `{ slug: ["a", "b"] }` |
| `(marketing)/precos/` | `/precos` | `{}` |
| `_components/` | not a route | |

[Project structure](estrutura) explains each file in more detail.

## Try a URL

Type a URL and see which `page.tsx` responds, the `params` and the chain of
layouts.

<div data-widget="rotas"></div>

## Dynamic routes

A folder in square brackets captures a segment. The name inside the brackets
becomes the key in `params`, always as a string:

```tsx app/tarefas/[id]/page.tsx
import type { PageProps } from "@oxact/client";

export default function Tarefa({ params, searchParams }: PageProps) {
  return (
    <main>
      <h1>Task {params.id}</h1>
      <p>Tab: {searchParams.get("aba") ?? "summary"}</p>
    </main>
  );
}
```

The value arrives decoded: `/tarefas/caf%C3%A9` gives `params.id = "café"`. The
name must be a JavaScript identifier (`[id]`, `[slug]`, `[user_id]`). To
convert and validate the value, do it in the loader and call `notFound()` if it
isn't valid.

## Catch-all

`[...name]` captures one or more segments, as a list:

```tsx app/docs/[...slug]/page.tsx
import type { PageProps } from "@oxact/client";

export default function Docs({ params }: PageProps) {
  const slug = params.slug as string[];
  return <h1>Docs: {slug.join(" / ")}</h1>;
}
```

`/docs/guia/rotas` gives `slug = ["guia", "rotas"]`. `/docs` on its own doesn't
match. The catch-all must be the last segment: `app/[...slug]/editar/page.tsx`
fails the build.

## Optional catch-all

`[[...name]]` also matches zero segments. `/docs` gives `slug = []`.

:::aviso Don't combine it with a page in the same folder
`app/docs/page.tsx` together with `app/docs/[[...slug]]/page.tsx` is a build
error: the optional catch-all also answers `/docs`, so both routes would match
the same URL. Pick one. The same goes for `[id]` and `[slug]` in the same
folder, and for `page.tsx` next to `route.ts`.
:::

## Groups

A folder in parentheses organizes routes without being part of the URL. The
common use is to give a set of pages its own layout:

```text
app/
├── layout.tsx
├── (marketing)/
│   ├── layout.tsx        # only for /precos and /contato
│   ├── precos/page.tsx   # /precos
│   └── contato/page.tsx  # /contato
└── tarefas/page.tsx      # /tarefas, without the (marketing) layout
```

Two routes that resolve to the same URL, such as `(a)/precos` and
`(b)/precos`, fail the build with "rotas em conflito" (conflicting routes).

## Private folders

Folders that start with `_` don't become routes, even if they contain a
`page.tsx`. Use them for components and shared code: `_components/`, `_db/`,
`_lib/`. Folders that start with `.` and `node_modules` are also ignored.

Regular files can sit next to the page without a private folder:
`app/tarefas/nova-tarefa.tsx` doesn't become a route, because only the special
names count.

## Route priority

When more than one route matches the URL, the most specific one wins. The
comparison goes segment by segment, from left to right:

1. static (`novo`)
2. dynamic (`[id]`)
3. catch-all (`[...slug]`)
4. optional catch-all (`[[...slug]]`)

The first segment that differs decides. With these routes:

```text
app/loja/novo/page.tsx
app/loja/[id]/page.tsx
app/[categoria]/promo/page.tsx
```

| URL | Route | Why |
|---|---|---|
| `/loja/novo` | `loja/novo` | In the 2nd segment, static beats dynamic. |
| `/loja/7` | `loja/[id]` | It's the only match. |
| `/loja/promo` | `loja/[id]` | In the 1st segment, `loja` (static) beats `[categoria]`. |
| `/roupas/promo` | `[categoria]/promo` | It's the only match. |

Two routes with the same shape, such as `app/[id]/page.tsx` and
`app/[slug]/page.tsx`, fail the build with "rotas em conflito". A trailing
slash is ignored: `/tarefas/` responds like `/tarefas`.

## Nested layouts

Each folder can have a `layout.tsx`. A page sits inside every layout along its
path, from the root down to its own folder:

```text
app/layout.tsx                  ← wraps everything
app/tarefas/layout.tsx          ← wraps /tarefas and /tarefas/[id]
app/tarefas/[id]/page.tsx
```

```tsx app/tarefas/layout.tsx
import { type LayoutProps, Link } from "@oxact/client";

export default function TarefasLayout({ children }: LayoutProps) {
  return (
    <section>
      <aside>
        <Link href="/tarefas">All</Link>
      </aside>
      {children}
    </section>
  );
}
```

Every layout receives the route's `params`. Only the root layout renders
`<html>`, `<head>` and `<body>`.

## Loading, errors and 404

In each folder, the order is: the layout on the outside; inside it, the
`error.tsx` boundary; inside that, the `loading.tsx` `<Suspense>`; inside that,
everything else (subfolders and the page).

```text
<Layout>
  <ErrorBoundary fallback={Error}>
    <Suspense fallback={<Loading />}>
      …subfolders and page
```

In practice:

- `loading.tsx` shows while something below it suspends (for example a
  component with `use(promise)`). During SSR, the fallback goes out in the
  first chunk of HTML and the content arrives later, in the same stream. The
  loader finishes before rendering starts, so it doesn't trigger `loading.tsx`.
- `error.tsx` doesn't catch errors from the `layout.tsx` in the same folder.
  For that, use the `error.tsx` in the parent folder.
- `error.tsx` also works during SSR: an error in the loader or outside a
  `<Suspense>` responds with `500` and the `error.tsx` closest to the page,
  inside the layouts above it. If that one fails too, the parent's is used,
  then `global-error.tsx`. The browser hydrates the same page, and `reset()`
  reloads.
- In production, `error.message` is generic (`Internal Server Error`) and
  `error.digest` is the code that shows up in the server log; in dev, the
  message is the real one.
- `not-found.tsx` only applies at the root. It shows when no route matches or
  when something calls `notFound()`, always with status `404`.
  `forbidden.tsx` and `unauthorized.tsx` work the same way, with `403` and
  `401`.
- Without these files, the framework shows neutral pages in English. To change
  the text or the language, create the file.

## Navigation

`Link` is an `<a>` that navigates without reloading the page:

```tsx
import { Link } from "@oxact/client";

<Link href="/tarefas/1">Open</Link>
<Link href="/entrar" replace>Sign in</Link>          {/* replaces the history entry */}
<Link href="/relatorio" prefetch={false}>Report</Link>
```

- On hover or focus, `Link` already loads the route's modules. Not the data:
  that is only fetched on click.
- Clicks with Ctrl, Cmd, Shift or Alt, a `target` other than `_self`,
  `download` and links to another origin keep the browser's normal behavior.
- When navigating, the client loads the modules and the loader data, and only
  then changes the URL and the screen. Then it scrolls to the top, or to the
  URL's `#hash`.
- If loading the data fails (status 500, for example), the browser loads the
  full URL and the server responds.

To navigate from code, use the hooks:

```tsx app/_components/busca.tsx
import { useParams, usePathname, useRouter, useSearchParams } from "@oxact/client";

export function Busca() {
  const router = useRouter();
  const pathname = usePathname();           // "/tarefas"
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();   // URLSearchParams

  return (
    <input
      defaultValue={searchParams.get("q") ?? ""}
      onChange={(e) => router.replace(`${pathname}?q=${encodeURIComponent(e.target.value)}`)}
    />
  );
}
```

| `useRouter()` method | What it does |
|---|---|
| `push(href)` | Navigates and pushes onto the history. |
| `replace(href)` | Navigates and replaces the current entry. |
| `back()` | Goes back one entry (`history.back()`). |
| `prefetch(href)` | Loads the route's modules before the click. |
| `refresh()` | Fetches the current route's data again. |

After every successful action, the framework already calls the equivalent of
`refresh()`: the page's data updates on its own.

## Typed routes

The Vite plugin generates `.oxact/routes.d.ts` with the union of the routes in `app/` and the parameters of each one. With the file in `tsconfig.json` (`create-oxact` already includes it), a wrong `href` becomes a `tsc` error:

```json tsconfig.json
{ "include": ["app", "vite.config.ts", ".oxact/*.d.ts"] }
```

```tsx
<Link href="/tarefas/1">ok</Link>
<Link href="/tarefa/1">error: does not exist</Link>   {/* Type '"/tarefa/1"' is not assignable… */}
router.push(`/tarefas/${id}?tab=history`);             // ok: query and #hash are free
redirect("https://example.com");                       // ok: external address
```

- They apply to `Link href`, `router.push`/`replace`/`prefetch`, `redirect()` and `<Form action>`.
- `PageProps<"/tarefas/[id]">` types `params` (`{ id: string }`; a catch-all is `string[]`) and infers `data` from the route's `page.server.ts` `loader`. `PageProps<Data>` keeps working.
- `usePathname()` returns an app route, so `` `${usePathname()}?q=…` `` is a valid target too.
- A target built at runtime (from an API, for example) goes through `href("/anything")`, from `@oxact/client`.
- The file is rewritten by `npm run dev` when a route is created or removed, and on every build. Do not commit it (`create-oxact` already adds `.oxact/` to `.gitignore`). To turn it off: `oxact({ typedRoutes: false })`.

## `notFound()`, `forbidden()`, `unauthorized()` and `redirect()`

They interrupt rendering. They work in the page, in its components, in the
loader and in route handlers:

```ts app/tarefas/[id]/page.server.ts
import { type LoaderArgs, notFound, redirect } from "@oxact/client";

export async function loader({ params, session }: LoaderArgs) {
  if (!session) redirect("/entrar");
  const id = Number(params.id);
  if (!Number.isInteger(id)) notFound();
  return { id };
}
```

- `notFound()` responds with `404` and `app/not-found.tsx`.
- `forbidden()` responds with `403` and `app/forbidden.tsx`; `unauthorized()`,
  with `401` and `app/unauthorized.tsx`.
- `redirect(url, status?)` responds with `307` by default. It accepts `301`,
  `302`, `303`, `307` and `308`. During client-side navigation, the router goes
  to the destination.
- Inside a `loading.tsx`, the status is still correct if the signal arrives
  before the first byte.

## Who can see it: `policy`

A `policy` in a layout protects the whole folder. It is checked **in Rust,
before any JS of the route runs**: the loader and the page don't even run.

```tsx app/admin/layout.tsx
import type { RoutePolicy } from "@oxact/client";

export const policy: RoutePolicy = { type: "roles", roles: ["admin"] };
```

- No session: `401` with `unauthorized.tsx`. With `redirect: "/entrar"` in the
  policy, a `307` there instead.
- A session without the role: `403` with `forbidden.tsx`.
- The types are the same as in [actions](actions): `public`, `authenticated`
  and `roles`.
- Policies add up from the root layout down to the route. A `page.server.ts`
  or a `route.ts` can export its own too.
- It applies on load, on client-side navigation and to the folder's route
  handlers.

## Metadata

Export `metadata` from `layout.tsx`, `page.tsx` or `page.server.ts`, or
`generateMetadata` to compute it from loader data:

```tsx app/layout.tsx
export const metadata = { title: { default: "Shop", template: "%s · Shop" } };
```

```tsx app/tarefas/page.tsx
export const metadata = { title: "Tasks", description: "Your tasks." };
```

The page title becomes `Tasks · Shop`. Open Graph, canonical, icons and the
rest are in [metadata](metadata).

## Page without JavaScript

```ts app/sobre/page.server.ts
export const hydrate = false;
```

The page ships with HTML and CSS only, without any script. `Link`s become
regular links, with the browser's normal navigation. This suits content and
marketing pages. In `npm run dev` the page still has JS, so HMR keeps
working; the effect shows up in the build.
