---
titulo: Páginas estáticas
descricao: generateStaticParams, HTML pré-renderizado no executável, dynamicParams e o build --static para um site sem servidor.
---

Nesta página você vai pré-renderizar páginas no build, entender para onde vai o HTML e exportar um site estático inteiro com `npm run build -- --static`.

## O que o build pré-renderiza

Ao final do `npm run build`, o próprio snapshot do app renderiza as rotas que já podem sair do cache:

- rotas sem parâmetros com [`cache`](cache#isr) (ISR);
- rotas com `export const dynamic = "force-static"`;
- as URLs que o `generateStaticParams` lista.

O resto continua como antes: renderizado a cada requisição, em streaming. Rotas com `policy` ficam de fora (dependem da sessão).

:::abas
```ts app/blog/[slug]/page.server.ts
import { posts } from "../_posts";

// As URLs que o build pré-renderiza.
export function generateStaticParams() {
  return posts.map((post) => ({ slug: post.slug }));
}

// Fora da lista: 404 (sem rodar o loader).
export const dynamicParams = false;

export function loader({ params }: { params: { slug: string } }) {
  return posts.find((post) => post.slug === params.slug);
}
```
```ts app/sobre/page.server.ts
// Sem parâmetros e sem loader: estática.
export const dynamic = "force-static";
```
:::

O resumo do build mostra o que foi pré-renderizado e o que ficou dinâmico:

```text
  páginas estáticas       4     6.2 KB → 2.8 KB em brotli (97 ms)
    dinâmicas (13): /admin/financeiro, /tarefas/[id], /docs/[...slug], …
    aviso: /tarefas: respondeu 500 (fica de fora; renderizada na primeira requisição)
```

Uma página que falha no build (um loader que precisa do banco sem `DATABASE_URL`, por exemplo) só fica de fora, com um aviso. O build passa `DATABASE_URL` e `OXACT_ALLOW_NET` para os loaders, se estiverem definidos. `OXACT_SSG_VERBOSE=1` mostra por que cada rota ficou dinâmica.

## Para onde vai o HTML

- O HTML vai **já comprimido** (brotli no nível 11 e gzip) para `dist/server/prerender/`, com um `manifest.json`.
- `npm run build -- --binary` leva as páginas para dentro do **executável único**.
- No boot, as páginas entram no [ISR](cache#isr), **já quentes**: o primeiro acesso a cada uma já é um `HIT`, sem passar pelo V8.

Uma página listada sem `cache` fica no cache até um `revalidatePath`/`revalidateTag` ou um build novo. Com `cache = { revalidate: 60 }`, ela é regenerada em segundo plano depois do prazo, como qualquer página ISR. A CSP repete o nonce que o build pôs nos scripts.

## Opções do `page.server.ts`

| Export | Valores | O que faz |
|---|---|---|
| `generateStaticParams` | `() => Params[]` (pode ser `async`) | URLs para pré-renderizar. Catch-all recebe uma lista: `{ slug: ["guia", "rotas"] }` |
| `dynamicParams` | `true` (padrão), `false` | `false`: parâmetro fora da lista responde 404, no SSR e na navegação no cliente |
| `dynamic` | `"auto"` (padrão), `"force-static"`, `"force-dynamic"` | `force-static`: pré-renderiza e guarda no cache. `force-dynamic`: nunca, nem no `--static` |

Com `dynamicParams` padrão, um parâmetro fora da lista é renderizado na primeira requisição e também fica no cache.

## Site estático: `build --static`

```bash
$ oxact build --static site/
  site estático           5 páginas + 8 arquivos, 13.7 KB de HTML (30 ms)  site/
```

Como o `output: 'export'` do Next: todas as páginas viram HTML, e a pasta pode ir para qualquer hospedagem estática (Nginx, GitHub Pages, um bucket com CDN).

| Arquivo | De onde vem |
|---|---|
| `index.html`, `sobre.html`, `blog/primeiro.html` | Cada página (com `trailingSlash: true`, `sobre/index.html`) |
| `404.html` | O `not-found.tsx` |
| `robots.txt`, `sitemap.xml`, `manifest.webmanifest` | Os arquivos de metadata |
| `feed.json` | Um `route.ts` só com `GET` e `export const dynamic = "force-static"` |
| `assets/…` | O JS e o CSS do cliente |

As páginas hidratam normalmente. A navegação no cliente pede os dados da rota ao servidor; num site estático esse pedido falha e o navegador carrega a página inteira, que já existe como HTML.

O build **falha com a lista** do que exige servidor:

```text
Error: o app precisa de servidor; `--static` não consegue exportar:
  - /api/eco: route handler dinâmico (só GET com `export const dynamic = "force-static"` e sem parâmetros vira arquivo)
  - /tarefas/[id]: rota com parâmetros sem generateStaticParams
  - /admin: tem policy (depende da sessão)
  - server actions (app/tarefas/actions.ts#criarTarefa)
  - app/proxy.ts roda a cada requisição
  - oxact.config: redirects, rewrites ou headers precisam do servidor
```

Uma página que lê `headers()`, `cookies()` ou chama `connection()` também é recusada. Imagens com `<Image>` passam por `/_oxact/image`, que precisa do servidor: o build avisa, e `images: { unoptimized: true }` no `oxact.config.ts` resolve.

:::nota Números
Num app com 500 páginas de blog (binário release): o pré-render leva cerca de 0,3 s no build (688 KB de HTML → 162 KB em brotli), o boot não muda de forma mensurável e o primeiro acesso a um post sai em 0,4 a 1,5 ms (`HIT`), contra cerca de 29 ms sem o SSG (`MISS`, a primeira renderização num isolate novo).
:::
