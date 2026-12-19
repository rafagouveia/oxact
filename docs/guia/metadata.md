# Metadata, sitemap e robots

## `metadata` e `generateMetadata`

No formato do Next, em `layout.tsx`, `page.tsx` e `page.server.ts`:

```ts
// app/layout.tsx
export const metadata = {
  metadataBase: "https://loja.com",
  title: { default: "Loja", template: "%s · Loja" },
  openGraph: { siteName: "Loja", type: "website" },
};
```

```ts
// app/produtos/[id]/page.server.ts
export async function loader({ params }) { return { produto: await buscar(params.id) }; }

export function generateMetadata({ params, searchParams, data }, parent) {
  return {
    title: data.produto.nome,                  // "Camisa · Loja"
    alternates: { canonical: `/produtos/${params.id}` },
    openGraph: { images: [{ url: data.produto.foto, width: 1200, height: 630 }] },
  };
}
```

- Do layout raiz até a página, cada nível troca as chaves que define (inteiras:
  um `openGraph` na página substitui o do layout). `parent` é a metadata dos
  níveis acima.
- `title.template` vale para os níveis de baixo; `title.absolute` ignora o
  template.
- Campos: `title`, `description`, `applicationName`, `authors`, `keywords`,
  `creator`, `publisher`, `robots` (com `googleBot`), `alternates`
  (`canonical`, `languages` → `hreflang`, `media`, `types`), `openGraph`
  (imagens, vídeos, áudio, artigo), `twitter`, `icons`, `manifest`,
  `verification`, `appleWebApp`, `formatDetection`, `other`.
- `viewport`/`generateViewport`: `width`, `initialScale`, `themeColor` (com
  `media`), `colorScheme`...
- URLs relativas viram absolutas com `metadataBase`.
- `generateMetadata` recebe os dados do loader e pode usar `headers()`. A
  metadata resolvida no servidor vai junto na hidratação e na navegação no
  cliente.

## `sitemap.ts`, `robots.ts`, `manifest.ts`

Na raiz de `app/`, exportando uma função default:

```ts
// app/sitemap.ts → /sitemap.xml
export default function sitemap() {
  return [{ url: "https://loja.com/", changeFrequency: "weekly", priority: 1, lastModified: new Date() }];
}

// app/robots.ts → /robots.txt
export default function robots() {
  return { rules: { userAgent: "*", disallow: "/admin" }, sitemap: "https://loja.com/sitemap.xml" };
}

// app/manifest.ts → /manifest.webmanifest
export default function manifest() {
  return { name: "Loja", short_name: "Loja", start_url: "/", display: "standalone" };
}
```

O resultado fica no cache do Rust (todas as threads) até o próximo deploy, ou
por `export const revalidate = 3600` segundos. `revalidatePath("/sitemap.xml")`
ou `revalidateTag("oxact:metadata")` geram de novo. Em dev, nunca há cache.
