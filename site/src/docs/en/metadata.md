---
titulo: SEO
descricao: metadata and generateMetadata in Next's format (title with template, Open Graph, Twitter, canonical, icons, viewport) and the sitemap.ts, robots.ts and manifest.ts files.
---

## `metadata`

Export `metadata` from `layout.tsx`, `page.tsx` or `page.server.ts`:

```tsx app/layout.tsx
import type { Metadata } from "@oxact/client";

export const metadata: Metadata = {
  metadataBase: "https://shop.com",
  title: { default: "Shop", template: "%s · Shop" },
  description: "The best shop.",
  openGraph: { siteName: "Shop", type: "website" },
  icons: { icon: "/favicon.svg", apple: "/apple-touch-icon.png" },
};
```

```tsx app/sobre/page.tsx
export const metadata = { title: "About", alternates: { canonical: "/sobre" } };
```

The page goes out with `<title>About · Shop</title>`, the layout's
`description`, `og:site_name` and `<link rel="canonical" href="https://shop.com/sobre">`.

- Levels merge from the root layout down to the page. Each level replaces
  **the whole key** it sets: an `openGraph` in the page replaces the layout's
  (as in Next).
- `title.template` applies to the levels below; `title.default` is the title
  for whoever doesn't set one; `title.absolute` ignores the template.
- `metadataBase` makes relative URLs absolute (canonical, alternates, Open
  Graph, Twitter, icons).

## `generateMetadata`

For metadata that depends on the URL or on data, export `generateMetadata`,
preferably in `page.server.ts`, next to the loader:

```ts app/produtos/[id]/page.server.ts
import type { LoaderArgs, MetadataArgs } from "@oxact/client";

export async function loader({ params }: LoaderArgs) {
  return { product: await findProduct(params.id) };
}

export function generateMetadata({ params, data }: MetadataArgs, parent) {
  const { product } = data as Awaited<ReturnType<typeof loader>>;
  return {
    title: product.name,
    openGraph: { title: product.name, images: [{ url: product.photo, width: 1200, height: 630 }] },
  };
}
```

- It receives `params`, `searchParams` and `data` (what the loader returned)
  and, in `parent`, the metadata of the levels above.
- It can use `headers()` and `cookies()` (the page becomes dynamic).
- The metadata resolved on the server travels with the hydration data and with
  `/_oxact/data` on client-side navigation: the title changes without a
  reload.

## Fields

| Field | Becomes |
|---|---|
| `title`, `description`, `applicationName`, `keywords`, `authors`, `creator`, `publisher`, `generator`, `referrer`, `category` | `<title>` and `<meta name>` |
| `robots` (text or `{ index, follow, ..., googleBot }`) | `<meta name="robots">` and `googlebot` |
| `alternates.canonical`, `alternates.languages`, `media`, `types` | `<link rel="canonical">` and `<link rel="alternate" hreflang>` |
| `openGraph` (title, description, url, siteName, locale, type, images, videos, audio, publishedTime, tags...) | `<meta property="og:...">` and `article:...` |
| `twitter` (card, site, creator, title, description, images) | `<meta name="twitter:...">` |
| `icons` (`icon`, `shortcut`, `apple`, `other`) and `manifest` | `<link rel="icon">`... |
| `verification`, `appleWebApp`, `formatDetection`, `other` | the matching `<meta>` |
| `viewport` / `generateViewport` (`width`, `initialScale`, `themeColor` with `media`, `colorScheme`) | `<meta name="viewport">`, `theme-color`, `color-scheme` |

## `sitemap`, `robots` and `manifest`

At the root of `app/`, exporting a default function:

:::abas
```ts app/sitemap.ts
export default function sitemap() {
  return [
    { url: "https://shop.com/", changeFrequency: "weekly", priority: 1 },
    { url: "https://shop.com/sobre", lastModified: new Date() },
  ];
}
```
```ts app/robots.ts
export default function robots() {
  return { rules: { userAgent: "*", disallow: "/admin" }, sitemap: "https://shop.com/sitemap.xml" };
}
```
```ts app/manifest.ts
export default function manifest() {
  return { name: "Shop", short_name: "Shop", start_url: "/", display: "standalone" };
}
```
:::

They answer at `/sitemap.xml`, `/robots.txt` and `/manifest.webmanifest`. The
result is kept in the Rust cache, shared by every thread, until the next
deploy. `export const revalidate = 3600` limits how long, in seconds;
`revalidatePath("/sitemap.xml")` or `revalidateTag("oxact:metadata")` in an
action regenerates it. In dev, it is always regenerated.
