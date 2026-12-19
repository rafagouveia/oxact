# Páginas estáticas (SSG)

```ts
// app/blog/[slug]/page.server.ts
export function generateStaticParams() {
  return [{ slug: "primeiro" }, { slug: "segundo" }];
}
export const dynamicParams = false;      // fora da lista: 404
// app/sobre/page.server.ts
export const dynamic = "force-static";   // ou "force-dynamic"
```

- O `oxact build` pré-renderiza, com o próprio snapshot, as rotas com
  `cache`, as `force-static` e as URLs de `generateStaticParams`. Rotas com
  `policy` ficam de fora. Uma página que falha no build (loader sem banco)
  só fica de fora, com aviso.
- O HTML vai **já comprimido** (brotli 11 e gzip) para
  `dist/server/prerender/` e para o executável único (campo opcional no
  cabeçalho do payload). No boot entra no ISR: **o primeiro acesso já é HIT**.
- Página listada sem `cache` fica no cache até `revalidatePath`/`revalidateTag`
  ou um build novo; com `cache.revalidate`, segue o ISR normal.
- `dynamicParams = false` vale no SSR e na navegação no cliente
  (`/_oxact/data`).

## `oxact build --static <pasta>`

Como o `output: 'export'`: `index.html`, `sobre.html` (ou `sobre/index.html`
com `trailingSlash`), `404.html`, `robots.txt`/`sitemap.xml`, route handlers
`GET` com `dynamic = "force-static"` e os assets do cliente. Falha com a lista
do que exige servidor: server actions, route handlers dinâmicos, `proxy.ts`,
rotas com policy, rotas com parâmetros sem `generateStaticParams`,
`headers()`/`cookies()`/`connection()` e regras do `oxact.config`.
`<Image>` precisa de `images: { unoptimized: true }`.

Implementação: `packages/server/src/static.ts` (o plano) e
`crates/server/src/ssg.rs` (renderização, export e aquecimento do ISR).

## Números (release, 500 páginas)

| Medida | Valor |
|---|---|
| Pré-render no build | ~0,33 s (688 KB de HTML → 162 KB em brotli) |
| Boot do servidor | sem diferença mensurável |
| 1º acesso a um post | 0,4–1,5 ms com SSG (`HIT`) contra ~29 ms sem (`MISS`) |
