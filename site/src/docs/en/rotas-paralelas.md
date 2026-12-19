---
titulo: Parallel routes
descricao: Slots (@modal, @feed) that the layout receives as props, default.tsx, and intercepting routes ((.), (..), (...)) to open a page in a modal without losing the URL.
---

Parallel routes let a layout show several pages at once, each in a **slot**.
Intercepting routes use a slot to open a page "on top of" the current one (the
photo modal) when navigating from inside the app, and the full page when the
URL is opened directly. The conventions are the Next.js App Router ones.

## Slots

A `@name` folder next to a `layout.tsx` is a slot. It is not part of the URL:
the layout receives its content in the `name` prop, besides `children`.

```text
app/dashboard/
├── layout.tsx          receives children, feed and team
├── page.tsx            /dashboard (children)
├── default.tsx         children when the URL only exists in a slot
├── @feed/
│   ├── page.tsx        /dashboard in the feed slot
│   ├── loading.tsx     loading for the slot only
│   └── default.tsx
└── @team/
    ├── settings/page.tsx /dashboard/settings in the team slot
    ├── error.tsx       error for the slot only
    └── default.tsx
```

```tsx app/dashboard/layout.tsx
import type { LayoutProps } from "@oxact/client";

export default function Dashboard({ children, feed, team }: LayoutProps<"feed" | "team">) {
  return (
    <div className="grid">
      <main>{children}</main>
      <aside>{feed}</aside>
      <aside>{team}</aside>
    </div>
  );
}
```

Each slot matches the URL on its own, with the folders inside it (`[id]`,
`[...x]`, groups), and can have its own `layout.tsx`, `loading.tsx` and
`error.tsx`: an error in the slot stays in the slot, the rest of the page goes
on. A slot page can have a `page.server.ts` with a `loader`.

## default.tsx is required

Every slot needs a `default.tsx`, as in Next 16. It is what the slot shows when
the URL matches none of its pages. Without it, the build fails with a clear
message. A URL that only exists in a slot (`/dashboard/settings` above) uses
the `default.tsx` of the slot's folder for `children`; without it, the build
also tells you.

## What the slot shows

| Situation | The slot shows |
|---|---|
| Page load (opening the link, reloading) | the slot page that matches the URL, else `default.tsx` |
| Client navigation, with a slot page for the URL | that page |
| Client navigation, without a slot page for the URL | **what it already showed**, with its state |
| Back and forward | exactly what the history entry showed |

The history stores, per entry, what each slot showed. That is why going back
restores the whole screen, and reloading falls back to the page-load rule.

## Intercepting routes

Inside a slot, a folder starting with `(.)`, `(..)`, `(..)(..)` or `(...)`
**intercepts** another route:

| Prefix | Intercepts |
|---|---|
| `(.)photo` | `photo` at the slot's level |
| `(..)photo` | `photo` one segment up |
| `(..)(..)photo` | two segments up |
| `(...)photo` | `/photo`, from the root of `app/` |

Levels count URL segments: groups `(x)` and slots `@x` do not count.

```text
app/gallery/
├── layout.tsx                       receives children and modal
├── page.tsx                         /gallery
├── photo/[id]/page.tsx              /gallery/photo/1 (the full page)
└── @modal/
    ├── default.tsx                  nothing (the closed modal)
    └── (.)photo/[id]/
        ├── page.tsx                 /gallery/photo/1 inside the modal
        └── page.server.ts           the modal's loader
```

- Clicking a `<Link href="/gallery/photo/1">` inside the gallery opens the
  photo in the `modal` slot; the list stays mounted, with its state, and the
  URL changes.
- Opening `/gallery/photo/1` directly, reloading or sharing the link renders
  the full page (`photo/[id]/page.tsx`).
- **Back closes the modal**; forward reopens it.

The intercepted route must exist as a real page: without `photo/[id]/page.tsx`
the build fails (reloading would be a 404).

:::dica Closing the modal when navigating elsewhere
In client navigation, a slot without a page for the new URL keeps what it
showed, so a regular link to another page leaves the modal open (as in Next).
To close it, add a catch-all page that returns `null`: `@modal/[...all]/page.tsx`.
:::

## Server and security

- SSR renders each slot with the page that matches the URL or its `default`,
  with the loaders. Interception only exists in client navigation.
- During navigation, a slot's data comes from `/_oxact/data?url=...&slot=...`,
  which goes through redirects, `proxy.ts` and the URL's policies, like the
  page. An intercepted route's policy is the real route's (the full page):
  put the `policy` in its layout or `page.server.ts`.
- A page with slots always ships the router's JS (the "page without JS"
  detection keeps it hydrated).

## In RSC mode

With `rsc: true`, slots work on page load and on every navigation (the slot
shows the page that matches the URL or its `default`, with `loading` and
`error`). **Interception and slot memory during navigation do not**: the link
to the photo opens the full page, and a slot without a page for the new URL
goes back to its `default`. The reason is security: in RSC the server renders
the whole tree, and accepting "what each slot showed" from the browser would
make the server render URLs that did not go through the proxy. In SSR mode
(the default), every slot URL goes through the same gate as the page.

## Migrating from Next

| Next | Oxact |
|---|---|
| `app/@modal/...` | same |
| `default.js` (required in 16) | `default.tsx`, same (required) |
| `(.)`, `(..)`, `(..)(..)`, `(...)` | same, only inside a slot |
| intercepting route outside a slot | not supported (put it in a `@slot`) |
| `@slot` inside a `@slot` | not supported |
| `template.tsx` | does not exist (the layout does not remount; use a `key`) |
| `route.ts` inside a slot | not supported |
| nested `default.js` inside the slot | only the one at the slot's root |
| interception in RSC mode | no (see above) |
| native build (`--native`) | refuses `@slot` and `(.)` with an error: use the Vite build |
| `migrate` | keeps the folders, creates any missing `default.tsx` and reports interception outside a slot ([Migrating from Next.js](migrar-do-next)) |
