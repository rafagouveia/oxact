---
titulo: APIs do Next
descricao: A situação de cada API do next/*: compatível, com diferenças ou não suportada, e o que usar no lugar.
---

Esta tabela diz, para cada API do `next/*`, se ela funciona igual, com diferenças ou não existe no Oxact, e o que usar no lugar. O passo a passo da migração está em [Migrar do Next](migrar-do-next).

Gerada de `packages/next/src/compat.ts` (`node scripts/next-compat-table.mjs --write`), a mesma tabela que o plugin e o codemod usam.

| API do Next | Situação | No Oxact |
|---|---|---|
| `next` (padrão) | ❌ não suportado | Servidor próprio do Next (`next()`): use `npm start` ou o executável do `build --binary`. |
| tipos de `next`: `Metadata`, `Viewport`, `ResolvingMetadata`, `ResolvingViewport`, `MetadataRoute`, `NextConfig`, ~~`NextPage`~~, ~~`GetServerSideProps`~~, ~~`GetStaticProps`~~, ~~`GetStaticPaths`~~, ~~`NextApiRequest`~~, ~~`NextApiResponse`~~ | ⚠️ com diferenças | Os riscados são do Pages Router. |
| `next/link` (padrão) | ⚠️ com diferenças | `@oxact/next/link`. `href` aceita objeto (`{ pathname, query, hash }`) e vai como está escrito (como no App Router); `locale` põe o prefixo do i18n; `scroll`, `passHref` e `shallow` são aceitos e ignorados; `legacyBehavior` passa `href` e `onClick` ao filho; `prefetch={null}` ou `"auto"` = prefetch ao passar o mouse (não na viewport). |
| `useLinkStatus` (`next/link`) | ⚠️ com diferenças | `@oxact/next/link`. `pending` é sempre `false`: a navegação do Oxact não expõe o estado por link. |
| tipos de `next/link`: `LinkProps` | ✅ compatível | — |
| `useRouter` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. `push`/`replace` aceitam e ignoram `{ scroll }`; `forward()` usa o histórico do navegador; `prefetch` carrega os módulos e os dados da rota. |
| `usePathname` (`next/navigation`) | ✅ compatível | `usePathname` de `@oxact/client`. |
| `useSearchParams` (`next/navigation`) | ✅ compatível | `useSearchParams` de `@oxact/client`. Devolve um `URLSearchParams` (que é um superconjunto do `ReadonlyURLSearchParams`). |
| `useParams` (`next/navigation`) | ✅ compatível | `useParams` de `@oxact/client`. |
| `notFound` (`next/navigation`) | ✅ compatível | `notFound` de `@oxact/client`. |
| `forbidden` (`next/navigation`) | ✅ compatível | `forbidden` de `@oxact/client`. Com `app/forbidden.tsx` (403). Sem a flag `authInterrupts`: já vem ligado. |
| `unauthorized` (`next/navigation`) | ✅ compatível | `unauthorized` de `@oxact/client`. Com `app/unauthorized.tsx` (401). |
| `redirect` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. 307 no servidor e `replace` no cliente; o segundo argumento (`RedirectType`) é ignorado. |
| `permanentRedirect` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. 308 no servidor; no cliente, `replace`. |
| `RedirectType` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. `push` e `replace`, aceitos e ignorados por `redirect()`. |
| `ReadonlyURLSearchParams` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. É o `URLSearchParams` do navegador. |
| `useSelectedLayoutSegment` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. Sem argumento, o primeiro segmento do caminho (como no layout raiz); com o nome de um slot, o da URL que o slot mostra (`null` no `default.tsx`). Segmentos de URL, não de pasta: grupos `(x)` e `(.)` não aparecem. No modo RSC, o slot não é considerado. |
| `useSelectedLayoutSegments` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. Como `useSelectedLayoutSegment`, com todos os segmentos (`[]` com o slot no `default.tsx`). |
| `unstable_rethrow` (`next/navigation`) | ⚠️ com diferenças | `@oxact/next/navigation`. Relança `notFound()`, `redirect()`, `forbidden()` e `unauthorized()`. |
| `useServerInsertedHTML` (`next/navigation`) | ❌ não suportado | Não há como injetar HTML no stream do SSR. CSS-in-JS em runtime (styled-components, Emotion) não é suportado: use CSS Modules, Tailwind ou um CSS-in-JS que extrai no build (vanilla-extract, Panda). |
| `headers` (`next/headers`) | ✅ compatível | `headers` de `@oxact/server/headers`. No componente, só durante o SSR; quem lê fica fora do ISR. |
| `cookies` (`next/headers`) | ⚠️ com diferenças | `cookies` de `@oxact/server/headers`. `set`/`delete` só em route handlers e no proxy (no Next, também em Server Actions). O cookie de sessão do Oxact não aparece. |
| `draftMode` (`next/headers`) | ✅ compatível | `draftMode` de `@oxact/server/headers`. Cookie assinado pelo Rust; tira a requisição do ISR, do SSG e do `<Cached>`. `enable()`/`disable()` em route handlers e no proxy. |
| `next/image` (padrão) | ⚠️ com diferenças | `@oxact/next/image`. Otimizador em Rust (`/_oxact/image`, AVIF/WebP). `preload` = `priority`; `loader` gera o `src` e desliga o otimizador; `onLoadingComplete` vira `onLoad`; `layout`/`objectFit` legados são traduzidos. SVG e AVIF de entrada saem como estão. |
| `getImageProps` (`next/image`) | ⚠️ com diferenças | `@oxact/next/image`. Mesmo resultado do `<Image>` (props do `<img>` e o preload). |
| tipos de `next/image`: `ImageProps`, `StaticImageData`, `ImageLoader` | ✅ compatível | — |
| `next/legacy/image` | ❌ não suportado | Use `next/image` (o `<Image>` atual); `layout` e `objectFit` são traduzidos por ele. |
| `next/script` (padrão) | ⚠️ com diferenças | `@oxact/next/script`. `src` e script inline (`children` ou `dangerouslySetInnerHTML`), com o nonce da CSP. `worker` (Partytown) vira `lazyOnload`. Inline com `beforeInteractive` roda na leitura do HTML. |
| tipos de `next/script`: `ScriptProps` | ✅ compatível | — |
| `next/form` (padrão) | ✅ compatível | `Form` de `@oxact/client`. GET com navegação no cliente e prefetch; com uma server action, funciona sem JS. |
| tipos de `next/form`: `FormProps` | ✅ compatível | — |
| `next/font/google` (`Inter`, `Roboto_Mono`…) | ⚠️ com diferenças | `@oxact/next/font/google`. Convertida no build para `googleFont`: `weight` → `weights`, `style` → `styles`; `axes` é ignorado (a fonte variável vem inteira). As opções precisam ser literais. |
| `next/font/local` (padrão) | ⚠️ com diferenças | `@oxact/next/font/local`. Convertida no build para `localFont`; `declarations` é ignorado. As opções precisam ser literais. |
| `NextRequest` (`next/server`) | ⚠️ com diferenças | `@oxact/next/server`. Um `Request` com `nextUrl` e `cookies` (o proxy já recebe assim; nos route handlers os dois são calculados sob demanda). Sem `geo` e `ip`. |
| `NextResponse` (`next/server`) | ⚠️ com diferenças | `@oxact/next/server`. `next`, `rewrite`, `redirect` e `json` sobre `Response`; `response.cookies.set()` vira `Set-Cookie` validado pelo Rust. `rewrite` só para dentro do app. |
| `after` (`next/server`) | ✅ compatível | `after` de `@oxact/server/after`. Roda depois do último byte da resposta, com prazo próprio; não deixa a página dinâmica. |
| `connection` (`next/server`) | ✅ compatível | `connection` de `@oxact/server/headers`. |
| `userAgent` (`next/server`) | ❌ não suportado | Leia `(await headers()).get("user-agent")` e use um parser (ex.: `ua-parser-js`). |
| `userAgentFromString` (`next/server`) | ❌ não suportado | Use um parser de user agent (ex.: `ua-parser-js`). |
| `NextFetchEvent` (`next/server`) | ❌ não suportado | O proxy recebe só o `request`; para trabalho depois da resposta, `after()`. |
| `ImageResponse` (`next/server`) | ❌ não suportado | Imagens OG geradas não são suportadas (ver `next/og`). |
| tipos de `next/server`: `NextMiddleware`, `NextProxy`, `MiddlewareConfig`, `ProxyConfig` | ✅ compatível | — |
| `revalidateTag` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. O segundo argumento (perfil do `cacheLife`) é ignorado: invalida na hora. |
| `revalidatePath` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Invalida as páginas ISR do caminho; `type: "layout"` também invalida as filhas. |
| `updateTag` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Igual a `revalidateTag`: a próxima leitura já busca de novo. |
| `refresh` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Sem efeito: o Oxact já recarrega os dados da rota depois de toda action. |
| `unstable_cache` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Vira `cache.wrap` (cache em Rust, compartilhado pelos isolates). Os argumentos entram na chave (precisam ser JSON); `revalidate: false` = 1 ano. |
| `unstable_noStore` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Igual a `connection()`: a página sai do ISR. |
| `cacheLife` (`next/cache`) | ✅ compatível | `cacheLife` de `@oxact/server/cache`. Dentro de `"use cache"` (nativo): os mesmos perfis do Next 16, ou `{ revalidate, expire }`. |
| `cacheTag` (`next/cache`) | ✅ compatível | `cacheTag` de `@oxact/server/cache`. Dentro de `"use cache"` (nativo). |
| `unstable_cacheLife` (`next/cache`) | ✅ compatível | `cacheLife` de `@oxact/server/cache`. O `cacheLife` nativo. |
| `unstable_cacheTag` (`next/cache`) | ✅ compatível | `cacheTag` de `@oxact/server/cache`. O `cacheTag` nativo. |
| `unstable_expirePath` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Igual a `revalidatePath`. |
| `unstable_expireTag` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Igual a `revalidateTag`. |
| `next/dynamic` (padrão) | ⚠️ com diferenças | `@oxact/next/dynamic`. `React.lazy` + `Suspense`, com `loading`; `ssr: false` renderiza o `loading` no servidor e o componente só no navegador. Sem pré-carga dos chunks no HTML. |
| `useReportWebVitals` (`next/web-vitals`) | ✅ compatível | `useReportWebVitals` de `@oxact/client`. LCP, INP, CLS, FCP e TTFB. |
| `next/og` | ❌ não suportado | Imagens OG geradas (`ImageResponse`, `opengraph-image.tsx`) não são suportadas: o Oxact não leva satori/resvg no processo. Gere a imagem no build (um script) e sirva de `public/`, ou aponte `openGraph.images` para um serviço. |
| `next/head` | ❌ não suportado | Pages Router: use `metadata`/`generateMetadata` (ou `<title>` e `<meta>` direto no componente, React 19). |
| `next/router` | ❌ não suportado | Pages Router: use `useRouter`/`usePathname`/`useSearchParams` de `next/navigation`. |
| `next/document` | ❌ não suportado | Pages Router: o `<html>` fica no `app/layout.tsx`. |
| `next/app` | ❌ não suportado | Pages Router: o que é comum a todas as páginas fica no `app/layout.tsx`. |
| `next/error` | ❌ não suportado | Pages Router: use `error.tsx`, `not-found.tsx` e `notFound()`. |
| `next/amp` | ❌ não suportado | AMP saiu do Next 16 e não existe no Oxact. |
| `next/config` | ❌ não suportado | `publicRuntimeConfig`/`serverRuntimeConfig` não existem: use `env` do `nextCompat()` (fica no build) ou leia no loader. |
| `next/constants` | ❌ não suportado | Só servia ao `next.config`, que vira `oxact.config.ts`. |
| `next/jest` | ❌ não suportado | Use o Vitest (o app já é Vite). |
