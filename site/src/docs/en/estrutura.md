---
titulo: Project files
descricao: The role of each special file and folder in app/, of vite.config.ts and of the package.json scripts.
---

On this page you see what each file in an app does. Click a file in the tree to
read its role and an example snippet.

<div data-widget="arvore"></div>

## The `app/` folder

Each folder in `app/` is a URL segment. A folder becomes a route when it has a
`page.tsx`. Special files can end in `.tsx`, `.ts`, `.jsx` or `.js`. Any other
file is a regular module: it can sit next to the page without becoming a route.

```text
app/
├── layout.tsx            # required: renders <html>
├── page.tsx              # /
├── not-found.tsx         # 404 page
├── error.tsx             # rendering error in the browser
├── globals.css
├── _db/                  # private folder: not a route
│   └── index.ts
├── (marketing)/          # group: not part of the URL
│   └── precos/page.tsx   # /precos
└── tarefas/
    ├── layout.tsx        # wraps /tarefas and its subfolders
    ├── loading.tsx       # Suspense fallback
    ├── page.tsx          # /tarefas
    ├── page.server.ts    # loader, cache and hydrate (server only)
    ├── actions.ts        # "use server"
    └── [id]/page.tsx     # /tarefas/42
```

### `layout.tsx`

Wraps the pages in its folder and subfolders. It receives `children` and
`params`. The `app/` layout is required and renders `<html>`, `<head>` and
`<body>`: without it the build fails.

```tsx app/layout.tsx
import { type LayoutProps, Link } from "@oxact/client";
import "./globals.css";

export const metadata = { title: "My app" };

export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body>
        <nav>
          <Link href="/">Home</Link>
        </nav>
        {children}
      </body>
    </html>
  );
}
```

### `page.tsx`

The route's page. It exports a `default` component that receives `params`,
`searchParams` (a `URLSearchParams`) and `data` (whatever the loader returned).
This code ships to both the server and the browser.

### `page.server.ts`

Exists only on the server: the browser never imports this file. It can export:

| Export | What it does |
|---|---|
| `loader` | Function that fetches the page's data. Receives `params`, `searchParams`, `url` and `session`. See [Data and database](dados). |
| `cache` | Turns on ISR: `{ revalidate: 30, tags: ["tarefas"] }`. See [Cache and ISR](cache). |
| `hydrate` | `false` makes the page ship with HTML and CSS only, no JS. |

### `actions.ts` with `"use server"`

A file that starts with `"use server"` defines server actions. Each export must
be created with `action()`, with a Zod schema and a policy. In the browser, the
file becomes a stub that sends a `POST` to the server: its code and its imports
(database, secrets) never reach the client. The name `actions.ts` is just a
convention; what matters is the directive. See [Server actions](actions).

### `loading.tsx`

Becomes the `fallback` of a `<Suspense>` around the folder's content, inside
its layout. It shows while something below suspends, for example a component
that calls `use(promise)`. During SSR, the fallback HTML goes out first and the
content arrives later, in the same stream.

### `error.tsx`

The folder's error boundary, in the browser. It receives `error` and `reset`.
It handles rendering errors during client-side navigation and after hydration.
During SSR, an error outside a `loading.tsx` (or `<Suspense>`) responds with
`500` and a default error page.

```tsx app/error.tsx
import type { ErrorProps } from "@oxact/client";

export default function Erro({ error, reset }: ErrorProps) {
  return (
    <main>
      <h1>Something went wrong</h1>
      <p>{error.message}</p>
      <button type="button" onClick={reset}>Try again</button>
    </main>
  );
}
```

### `not-found.tsx`

The 404 page. Only the root file (`app/not-found.tsx`) is used. It shows when
no route matches the URL or when the page or the loader calls `notFound()`.
Without this file, the framework shows a plain 404 page.

### `globals.css`

CSS imported by the root layout. Any CSS imported by a route file goes into the
`<head>` already during SSR, including CSS imported by the route's components.
See [Styles and assets](estilos).

### Private folders `_x`

Folders that start with `_` don't become routes. Use them for shared code:
`_components/`, `_db/`, `_lib/`. Folders that start with `.` and
`node_modules` are also ignored.

### Groups `(x)`

A folder in parentheses organizes routes without being part of the URL:
`app/(marketing)/precos/page.tsx` responds at `/precos`. The group can have its
own `layout.tsx`.

## `vite.config.ts`

The app is a Vite project. The `oxact()` plugin reads `app/` and generates
the route table and the client and server entry points. You don't write any
bootstrap code.

```ts vite.config.ts
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), oxact()],
});
```

The plugin accepts one option, `appDir`, to use a different routes folder
instead of `app`. Other Vite plugins go in the same list, such as the Tailwind
one (see [Styles and assets](estilos)).

## `package.json`

Use the scripts in the generated app. The CLI does not read `.env` files. Set [environment variables](configuracao) in your shell.

```bash
$ DATABASE_URL=sqlite:app.db npm run dev
$ npm run build
$ npm run build:binary
$ npm start
```

The template's dependencies:

| Package | What for |
|---|---|
| `@oxact/client` | Page API: `Link`, hooks, `notFound`, `redirect`, types |
| `@oxact/server` | Server: `action`, `db`, `cache`, `revalidateTag` |
| `@oxact/router` | Routing and navigation (used by `client`) |
| `@oxact/vite` | Vite plugin |
| `@oxact/cli` | The Oxact command and the platform binary |
| `react`, `react-dom`, `zod` | React 19 and the action schemas |
