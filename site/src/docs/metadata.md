---
titulo: SEO
descricao: metadata e generateMetadata no formato do Next (título com template, Open Graph, Twitter, canonical, ícones, viewport) e os arquivos sitemap.ts, robots.ts e manifest.ts.
---

## `metadata`

Exporte `metadata` em `layout.tsx`, `page.tsx` ou `page.server.ts`:

```tsx app/layout.tsx
import type { Metadata } from "@oxact/client";

export const metadata: Metadata = {
  metadataBase: "https://loja.com",
  title: { default: "Loja", template: "%s · Loja" },
  description: "A melhor loja.",
  openGraph: { siteName: "Loja", type: "website" },
  icons: { icon: "/favicon.svg", apple: "/apple-touch-icon.png" },
};
```

```tsx app/sobre/page.tsx
export const metadata = { title: "Sobre", alternates: { canonical: "/sobre" } };
```

A página sai com `<title>Sobre · Loja</title>`, a `description` do layout, o
`og:site_name` e `<link rel="canonical" href="https://loja.com/sobre">`.

- Os níveis se juntam do layout raiz até a página. Cada nível troca **a chave
  inteira** que define: um `openGraph` na página substitui o do layout (como no
  Next).
- `title.template` vale para os níveis de baixo; `title.default` é o título de
  quem não define um; `title.absolute` ignora o template.
- `metadataBase` torna absolutas as URLs relativas (canonical, alternates,
  Open Graph, Twitter, ícones).

## `generateMetadata`

Para metadata que depende da URL ou dos dados, exporte `generateMetadata`,
de preferência no `page.server.ts`, ao lado do loader:

```ts app/produtos/[id]/page.server.ts
import type { LoaderArgs, MetadataArgs } from "@oxact/client";

export async function loader({ params }: LoaderArgs) {
  return { produto: await buscarProduto(params.id) };
}

export function generateMetadata({ params, data }: MetadataArgs, parent) {
  const { produto } = data as Awaited<ReturnType<typeof loader>>;
  return {
    title: produto.nome,
    openGraph: { title: produto.nome, images: [{ url: produto.foto, width: 1200, height: 630 }] },
  };
}
```

- Recebe `params`, `searchParams` e `data` (o que o loader devolveu) e, em
  `parent`, a metadata dos níveis de cima.
- Pode usar `headers()` e `cookies()` (a página fica dinâmica).
- A metadata resolvida no servidor vai junto na hidratação e no
  `/_oxact/data` da navegação no cliente: o título muda sem recarregar.

## Campos

| Campo | Vira |
|---|---|
| `title`, `description`, `applicationName`, `keywords`, `authors`, `creator`, `publisher`, `generator`, `referrer`, `category` | `<title>` e `<meta name>` |
| `robots` (texto ou `{ index, follow, ..., googleBot }`) | `<meta name="robots">` e `googlebot` |
| `alternates.canonical`, `alternates.languages`, `media`, `types` | `<link rel="canonical">` e `<link rel="alternate" hreflang>` |
| `openGraph` (title, description, url, siteName, locale, type, images, videos, audio, publishedTime, tags...) | `<meta property="og:...">` e `article:...` |
| `twitter` (card, site, creator, title, description, images) | `<meta name="twitter:...">` |
| `icons` (`icon`, `shortcut`, `apple`, `other`) e `manifest` | `<link rel="icon">`... |
| `verification`, `appleWebApp`, `formatDetection`, `other` | `<meta>` correspondentes |
| `viewport` / `generateViewport` (`width`, `initialScale`, `themeColor` com `media`, `colorScheme`) | `<meta name="viewport">`, `theme-color`, `color-scheme` |

## `sitemap`, `robots` e `manifest`

Na raiz de `app/`, exportando uma função default:

:::abas
```ts app/sitemap.ts
export default function sitemap() {
  return [
    { url: "https://loja.com/", changeFrequency: "weekly", priority: 1 },
    { url: "https://loja.com/sobre", lastModified: new Date() },
  ];
}
```
```ts app/robots.ts
export default function robots() {
  return { rules: { userAgent: "*", disallow: "/admin" }, sitemap: "https://loja.com/sitemap.xml" };
}
```
```ts app/manifest.ts
export default function manifest() {
  return { name: "Loja", short_name: "Loja", start_url: "/", display: "standalone" };
}
```
:::

Respondem em `/sitemap.xml`, `/robots.txt` e `/manifest.webmanifest`. O
resultado fica no cache do Rust, compartilhado por todas as threads, até o
próximo deploy. `export const revalidate = 3600` limita a duração em segundos;
`revalidatePath("/sitemap.xml")` ou `revalidateTag("oxact:metadata")`
numa action geram de novo. Em dev, sempre é gerado de novo.
