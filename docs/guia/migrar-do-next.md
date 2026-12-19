# Migrar do Next.js

O codemod `oxact migrate`, a camada `next/*` e a tabela de compatibilidade API por API.

Nesta página você migra um app Next.js (App Router) para o oxact: roda o codemod, entende o que ele mudou e o que ficou para você, e consulta a tabela de compatibilidade de cada API do `next/*`.

A meta não é rodar 100% do Next sem mudar nada. O oxact cobre o que mais aparece em código Next de verdade, com a API nativa quando ela é a mesma e uma camada fina (`@oxact/next`) quando há diferença. O que não tem equivalente vira um erro de build com a sugestão do que usar.

## Em três passos

```bash
$ npx oxact migrate ./meu-app
$ npx oxact migrate ./meu-app --write
$ cd meu-app
$ npm install && npx oxact build
```

1. O primeiro comando roda em `--dry-run`: mostra o diff de cada arquivo e o relatório, sem gravar nada.
2. `--write` aplica na própria pasta (use o git para revisar). `--out ../meu-app-oxact` copia o app e migra a cópia, deixando o original intacto.
3. Instale as dependências novas e compile. O `MIGRACAO.md` gravado no app lista o que ficou para você, com caixas de seleção.

O relatório separa quatro grupos:

| Grupo | O que é |
|---|---|
| Migrado automaticamente | Mudou e funciona igual. |
| Muda de comportamento | Já migrado, mas com uma diferença documentada (confira). |
| Edição manual | O codemod achou e apontou, mas não dá para mudar sozinho. |
| Bloqueia | Não suportado: o build falha com a sugestão (Pages Router, `next/og`...). |

Opções: `--rsc` (modo React Server Components, abaixo), `--json` (relatório para CI), `--no-diff`.

> **Dica: Teste com o seu app**
>
> O codemod lê o app inteiro em memória, usa a mesma AST do Vite 8 (oxc) e só troca os trechos que precisa. Rode primeiro sem `--write` e leia o diff: costuma levar menos de um segundo.

## O que o codemod faz

| No Next | Vira |
|---|---|
| `import Link from "next/link"` e os outros `next/*` | A API nativa quando é a mesma (`usePathname` de `@oxact/client`, `headers` de `@oxact/server/headers`); senão, a camada `@oxact/next/*` |
| `Inter({ subsets })` de `next/font/google`, `localFont` de `next/font/local` | `googleFont("Inter", {...})` e `localFont({...})` de `@oxact/client/font` |
| `next.config.(js\|mjs\|ts)` | `oxact.config.ts` (regras aplicadas em Rust), o `env` no `nextCompat()` e o `output` no script de build |
| `middleware.ts` (ou o `proxy.ts` da raiz) | `app/proxy.ts`, com `export function proxy` e os imports relativos corrigidos |
| `generateStaticParams`, `generateMetadata`, `dynamic`, `dynamicParams` no `page.tsx` | o `page.server.ts` (o navegador nunca importa esse arquivo) |
| `export const revalidate = 60` | `export const cache = { revalidate: 60 }` no `page.server.ts` (ISR em Rust) |
| Página `async` que busca dados | um `loader` no `page.server.ts`; a página recebe os dados em `data` |
| `"use cache"` em função `async` ou componente | fica: é nativo ([`"use cache"`](use-cache.md)); `cacheLife`/`cacheTag` passam para `@oxact/server/cache`. No topo do arquivo, numa função interna, `"use cache: private"` ou lendo `cookies()` lá dentro: edição manual (erro de build aqui) |
| `export const experimental_ppr = true` | `export const ppr = true` no `page.server.ts` ([PPR](ppr.md)); no modo RSC, PPR é erro de build (edição manual) |
| `template.tsx` sem `layout.tsx` na pasta | `layout.tsx` |
| `@slot` sem `default.tsx` | o `default.tsx` que falta (obrigatório, como no Next 16) |
| `app/[lang]` + middleware de `Accept-Language`, ou `i18n` no `next.config` | `i18n` no `oxact.config.ts` (negociação em Rust); o middleware que só negociava sai |
| `app/favicon.ico`, `app/icon.png`, `opengraph-image.png` | `public/` (os ícones pedem a tag no `metadata`) |
| `package.json` | scripts `oxact dev/build/start`, sem `next` e `eslint-config-next`, com `@oxact/*`, `vite` e `@vitejs/plugin-react` |
| `tsconfig.json`, `next-env.d.ts` | sem o plugin `next`; `oxact-env.d.ts` e as rotas tipadas (`.oxact/*.d.ts`) |
| (nada) | `vite.config.ts` com `nextCompat()`, `react()`, `oxact()` e os `paths` do tsconfig (`@/*`) |

Uma página que busca dados no servidor:

```tsx app/blog/[slug]/page.tsx (Next)
import { notFound } from "next/navigation";
import { getPost } from "@/lib/posts";

export default async function PostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  return <h1>{post.titulo}</h1>;
}
```
```tsx app/blog/[slug]/page.tsx (oxact)
import type { Data } from "./page.server";

export default function PostPage({ data }: { data: Data }) {
  const { post } = data;
  return <h1>{post.titulo}</h1>;
}
```
```ts app/blog/[slug]/page.server.ts (oxact)
import type { LoaderArgs } from "@oxact/client";
import { notFound } from "@oxact/client";
import { nextPageProps } from "@oxact/next/page";
import { getPost } from "@/lib/posts";

export async function loader(args: LoaderArgs) {
  const { params } = nextPageProps(args);
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  return { post };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```

O loader é o mesmo código que estava na página. Os dados chegam à página por JSON: um `Date` vira string, e `Map`, `Set` e classes não passam.

## O que muda no modelo

- **Server Components.** Por padrão o oxact faz SSR com hidratação: páginas e componentes rodam no servidor e no navegador. Componente `async` não funciona nesse modo; o codemod converte a página `async` em loader e aponta os outros (layouts e componentes `async`) como edição manual. Com `--rsc`, o codemod deixa as páginas `async` como estão e grava `rsc: true` no `oxact.config.ts` (veja [Server Components](rsc.md)). No modo RSC, as fontes chegam pelo CSS da rota, ainda sem `<link rel="preload">`.
- **`"use client"`** continua valendo: só marca o que vai ao navegador no modo RSC; no SSR não muda nada.
- **Cache.** O `fetch` não tem cache implícito (`next: { revalidate, tags }` é ignorado e o relatório aponta). Cache de página é o `cache` do `page.server.ts`; de trecho, `<Cached>`; de dados, `cache.wrap`. `revalidateTag(tag, "max")` invalida na hora (o perfil é ignorado). Veja [Cache e ISR](cache-e-isr.md).
- **`process.env` no servidor** não existe em tempo de execução. `NEXT_PUBLIC_*` e o `env` do `next.config` são trocados no build pelo `nextCompat()`, como no Next. Outras variáveis aparecem no relatório.
- **Proxy.** O `app/proxy.ts` não roda para arquivos estáticos (`/assets`, `public/`). O matcher roda em Rust, sem lookahead: o clássico `/((?!api|_next/static|...).*)` vira um teste em JS no começo do proxy, com o mesmo significado.
- **`params` e `searchParams`.** O oxact entrega `params` como objeto e `searchParams` como `URLSearchParams`. O codemod embrulha as props da página, do layout, do `generateMetadata` e do loader com `nextPageProps()` (de `@oxact/next/page`): os dois viram promises já resolvidas que também são os próprios objetos, então `await params`, `use(searchParams)` e `params.slug` (Next 14) funcionam.
- **`cookies().set()`** só vale em route handlers e no proxy (no Next, também em Server Actions).
- **Páginas sem interatividade** saem sem JS nenhum (`autoHydrate`): é o comportamento esperado, não um erro de hidratação.
- **`Link` e o i18n.** O `Link` de `next/link` usa o `href` como está escrito, como no App Router (`/${lang}/sobre`); com a prop `locale`, ganha o prefixo. O `Link` nativo completa sozinho com o locale da página.

## A camada `next/*` e o `nextCompat()`

O pacote `@oxact/next` tem um módulo por `next/*` (`@oxact/next/link`, `/navigation`, `/image`...) e o plugin do Vite `nextCompat()`:

```ts vite.config.ts
import { nextCompat } from "@oxact/next/vite";
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [nextCompat({ env: { SITE_NOME: "Meu site" } }), react(), oxact()],
  resolve: { tsconfigPaths: true },
});
```

- **Resolve `next/*` para a camada**, também nas dependências (`next-themes`, `@vercel/analytics/next`...), que o codemod não reescreve. Por isso é um pacote com plugin, e não só um codemod: o que está em `node_modules` continua importando `next/navigation`.
- **Falha o build** no que não é suportado, com o arquivo, a linha e a sugestão: `next/og`, `next/head`, `next/router`, `useServerInsertedHTML`...
- **Converte `next/font`** em `googleFont`/`localFont` no build, para o app que ainda não passou pelo codemod.
- **Troca `process.env.NEXT_PUBLIC_*`** e o `env` no build; `import.meta.env.NEXT_PUBLIC_*` também funciona.
- **`server-only`** vira um módulo vazio no servidor e um erro no bundle do navegador (no oxact o `page.tsx` também vai ao navegador: o acesso a dados fica no `page.server.ts`).

O plugin fica fora do `@oxact/vite`: quem não vem do Next não paga nada por ele.

## Convenções de arquivo

| No Next | No oxact |
|---|---|
| `layout`, `page`, `loading`, `error`, `not-found`, `global-error`, `route` | iguais |
| `forbidden.tsx`, `unauthorized.tsx` | iguais (sem a flag `authInterrupts`) |
| `template.tsx` | vira `layout.tsx` se a pasta não tiver um (não remonta na navegação); com os dois, edição manual |
| `@slot`, `default.tsx`, `(.)`, `(..)`, `(..)(..)`, `(...)` | iguais ([rotas paralelas](rotas-paralelas.md)); o codemod cria o `default.tsx` que faltar. Interceptação só dentro de um slot; no modo RSC, o link abre a página cheia |
| `middleware.ts` / `proxy.ts` na raiz | `app/proxy.ts` |
| `generateMetadata`, `generateStaticParams`, `revalidate`, `dynamic` no `page.tsx` | no `page.server.ts` (o codemod move); `revalidate` vira `cache` |
| `revalidate`/`dynamic` no `layout.tsx` | por página no oxact: edição manual |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | iguais, na raiz de `app/` |
| `favicon.ico`, `icon.png`, `opengraph-image.png` | em `public/`; os ícones e a imagem OG pedem a entrada no `metadata` |
| `opengraph-image.tsx`, `icon.tsx` (gerados) | não suportado: gere a imagem no build |
| `instrumentation.ts` | edição manual (OpenTelemetry nativo, configurado por variáveis) |
| `pages/` | não suportado (só App Router) |

## `next.config` → `oxact.config.ts`

O codemod avalia o `next.config` como o Next (a função recebe a fase, `redirects()` pode ser async) e grava o resultado:

| Campo do Next | No oxact |
|---|---|
| `redirects`, `rewrites`, `headers` | iguais no `oxact.config.ts`, aplicados em Rust; rewrite para fora do app (proxy reverso) vira edição manual |
| `images.remotePatterns`, `deviceSizes`, `imageSizes`, `formats`, `qualities`, `minimumCacheTTL`, `unoptimized` | iguais em `images`; `images.domains` vira `remotePatterns` |
| `trailingSlash` | igual |
| `env` | `nextCompat({ env })` no `vite.config.ts` |
| `output: "standalone"` | `oxact build --binary dist/app` (um executável com tudo) |
| `output: "export"` | `oxact build --static out` |
| `compress: false` | `server: { compression: false }` |
| `i18n` (Pages Router) | `i18n` no `oxact.config.ts`, com `cookie: "NEXT_LOCALE"`; as páginas vão para `app/[lang]/` (edição manual) |
| `basePath` | não suportado: bloqueia |
| `poweredByHeader`, `reactStrictMode`, `typedRoutes`, `experimental`, `webpack`... | ignorados, com o motivo no relatório |

Campo desconhecido vira aviso, nunca erro.

## i18n: `[lang]`, middleware e `NEXT_LOCALE`

No App Router, o i18n do Next é uma pasta `app/[lang]` e um middleware que lê o `Accept-Language` (e o cookie `NEXT_LOCALE`) e redireciona para `/<locale>/...`. No oxact, isso é o `i18n` do [`oxact.config.ts`](i18n.md), feito em Rust antes do proxy. O codemod:

- acha o `app/[lang]` (ou `[locale]`, que vira `param: "locale"`) e os `locales`/`defaultLocale` no middleware ou no arquivo que ele importa (o `i18n-config.ts` do exemplo da Vercel);
- grava `i18n` com `prefixDefault: true`: no padrão do middleware, todo caminho leva o prefixo, inclusive o do idioma padrão;
- **remove o middleware** quando ele só negociava o idioma, com aviso no relatório. Se ele faz mais (auth, headers), fica como `app/proxy.ts`, e a parte do idioma deixa de rodar (o caminho já chega com o locale);
- as rewrites ficam como estão: um caminho sem rota que uma rewrite `afterFiles` ou `fallback` atende segue sem o prefixo do locale (o i18n só leva ao `/<locale>/...` o que é de `[lang]` ou o que nada atende).

**`NEXT_LOCALE`.** O oxact guarda a preferência no cookie `OXACT_LOCALE`. Para os usuários não perderem a escolha, o codemod grava `i18n.cookie: "NEXT_LOCALE"` sempre que o app usava o cookie (e sempre no `i18n` do Pages Router, que o lia sozinho). O código que grava o cookie (um route handler, uma action) continua igual.

## Tabela de compatibilidade, API por API

Gerada de [`packages/next/src/compat.ts`](../../packages/next/src/compat.ts) (`node scripts/next-compat-table.mjs --write`), a mesma tabela que o plugin e o codemod usam.

| API do Next | Situação | No oxact |
|---|---|---|
| `next` (padrão) | ❌ não suportado | Servidor próprio do Next (`next()`): use `oxact start` ou o executável do `build --binary`. |
| tipos de `next`: `Metadata`, `Viewport`, `ResolvingMetadata`, `ResolvingViewport`, `MetadataRoute`, `NextConfig`, ~~`NextPage`~~, ~~`GetServerSideProps`~~, ~~`GetStaticProps`~~, ~~`GetStaticPaths`~~, ~~`NextApiRequest`~~, ~~`NextApiResponse`~~ | ⚠️ com diferenças | Os riscados são do Pages Router. |
| `next/link` (padrão) | ⚠️ com diferenças | `@oxact/next/link`. `href` aceita objeto (`{ pathname, query, hash }`) e vai como está escrito (como no App Router); `locale` põe o prefixo do i18n; `scroll`, `passHref` e `shallow` são aceitos e ignorados; `legacyBehavior` passa `href` e `onClick` ao filho; `prefetch={null}` ou `"auto"` = prefetch ao passar o mouse (não na viewport). |
| `useLinkStatus` (`next/link`) | ⚠️ com diferenças | `@oxact/next/link`. `pending` é sempre `false`: a navegação do oxact não expõe o estado por link. |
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
| `cookies` (`next/headers`) | ⚠️ com diferenças | `cookies` de `@oxact/server/headers`. `set`/`delete` só em route handlers e no proxy (no Next, também em Server Actions). O cookie de sessão do oxact não aparece. |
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
| `refresh` (`next/cache`) | ⚠️ com diferenças | `@oxact/next/cache`. Sem efeito: o oxact já recarrega os dados da rota depois de toda action. |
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
| `next/og` | ❌ não suportado | Imagens OG geradas (`ImageResponse`, `opengraph-image.tsx`) não são suportadas: o oxact não leva satori/resvg no processo. Gere a imagem no build (um script) e sirva de `public/`, ou aponte `openGraph.images` para um serviço. |
| `next/head` | ❌ não suportado | Pages Router: use `metadata`/`generateMetadata` (ou `<title>` e `<meta>` direto no componente, React 19). |
| `next/router` | ❌ não suportado | Pages Router: use `useRouter`/`usePathname`/`useSearchParams` de `next/navigation`. |
| `next/document` | ❌ não suportado | Pages Router: o `<html>` fica no `app/layout.tsx`. |
| `next/app` | ❌ não suportado | Pages Router: o que é comum a todas as páginas fica no `app/layout.tsx`. |
| `next/error` | ❌ não suportado | Pages Router: use `error.tsx`, `not-found.tsx` e `notFound()`. |
| `next/amp` | ❌ não suportado | AMP saiu do Next 16 e não existe no oxact. |
| `next/config` | ❌ não suportado | `publicRuntimeConfig`/`serverRuntimeConfig` não existem: use `env` do `nextCompat()` (fica no build) ou leia no loader. |
| `next/constants` | ❌ não suportado | Só servia ao `next.config`, que vira `oxact.config.ts`. |
| `next/jest` | ❌ não suportado | Use o Vitest (o app já é Vite). |

## Uma migração de verdade

O teste [`tests/migrate/run.mjs`](../../tests/migrate/run.mjs) (no CI) migra dois apps (o primeiro nos dois modos) e confere as páginas no navegador:

| App | Arquivos alterados | Codemod | Build | Edições manuais |
|---|---|---|---|---|
| `tests/migrate/next-blog` (Next 16.4: App Router, `Link`, `useRouter`, `next/image`, `next/font`, route handler, middleware, metadata, `generateStaticParams`, `next/dynamic`, `next/script`, `unstable_cache`, `@modal/(.)foto/[id]`, `[lang]` com middleware de idioma) | 33 | 0,04 s | 5,7 s | 1 (o script `next lint`) |
| o mesmo, com `--rsc` (páginas `async` como Server Components) | 31 | 0,03 s | 5,2 s | 1 |
| `benchmarks/next-app` (o app do benchmark) | 11 | 0,02 s | 2,5 s | 0 |

Build com o binário de debug, cache de fontes já cheio. Depois da migração, o teste confere: o loader de cada página, `generateMetadata` com `title.template`, o 404 do `not-found.tsx`, o redirect do proxy (ex-middleware), os redirects e rewrites da config, o route handler com `NextResponse.cookies`, `sitemap.xml` e `robots.txt`, a navegação no cliente pelo `Link` e pelo `useRouter().push`, o `next/dynamic` com `ssr: false`, o script inline do `next/script` (uma vez só), a foto aberta no `@modal` e fechada pelo voltar (no RSC, a página cheia), o redirect do idioma pelo `Accept-Language` e pelo cookie `NEXT_LOCALE` e a fonte do Google aplicada, sem erros no console nem violação de CSP. Por fim, o layout e a busca voltam a importar `next/*` direto, e o build com só o `nextCompat()` passa pelas mesmas verificações.

## Fora do escopo

- **Pages Router** (`pages/`, `next/router`, `next/head`, `getServerSideProps`).
- **Interceptação no modo RSC**, `@slot` dentro de `@slot` e `route.ts` num slot ([rotas paralelas](rotas-paralelas.md)).
- **`basePath`** do `next.config`, e as páginas do `i18n` do Pages Router (precisam ir para `app/[lang]`).
- **Imagens OG geradas** (`next/og`, `opengraph-image.tsx`).
- **CSS-in-JS em runtime** (styled-components, Emotion: dependem de `useServerInsertedHTML`).
- **A flag `cacheComponents`**: o `"use cache"` é nativo sem flag, e o PPR é por página (`ppr = true`); `"use cache"` no topo do arquivo e `"use cache: private"` não existem.
- **`userAgent()`**, `geo` e `ip` do `NextRequest`.

## Validar uma rota antes de migrar as demais

Na raiz que contém o projeto Next, gere o inventário em modo de leitura.
Use uma pasta de destino nova e mantenha o original para comparação.

```sh
npx oxact migrate ./meu-app --rsc --json > inventario.json
npx oxact migrate ./meu-app --rsc --out ./piloto
cd piloto
npm install
npx oxact build --analyze --strict-budgets
```

Para um piloto SSR convencional, omita `--rsc` nas duas chamadas. Revise o
inventário com uma pessoa antes de aceitar mudanças em middleware, sessão,
cookies e actions. Teste como visitante e com duas contas distintas. Preserve
os status de acesso, redirecionamentos, CSP e proteção de actions. Mantenha
dados por usuário fora do ISR compartilhado, inclusive nos layouts.

Experimente [a página do filtro](../../examples/rsc/app/filtro/page.tsx) e
[seu controle React](../../examples/rsc/app/filtro/filtro.tsx). A página fornece
os dados e só o controle usa estado. Navegue com Tab, digite “uva” e confira
“1 de 3” na região de status. Ative “Limpar filtro” com Enter. Os três itens
devem voltar sem navegação. Compare também o HTML inicial sem JavaScript.
Uma página de leitura como [estatica](../../examples/rsc/app/estatica/page.tsx)
pode dispensar JS. Não force `hydrate = false` para atingir uma meta de bytes
se o usuário precisa dos controles.

Para CI e agentes, leia `dist/client/.vite/oxact.json`. Em cada objeto
de `routes`, registre `path`, `autoHydrate`, `reason`, `jsPotential` e
`js`. Com `jsPotential: true`, a lista inclui grupos de cliente possíveis
no build RSC e pode superestimar uma rota. Com `autoHydrate: null` nesse
modo, o Flight decide por resposta. Em SSR, `null` também pode indicar
detecção desligada. Confirme em visita fria quais scripts vieram, inclusive
inline, e quais apareceram só depois da interação. Registre divergências de
conteúdo, console e bytes por rota antes de ampliar o piloto.

## Repetir uma adaptação revisada de SQLite

Uma receita local permite repetir a migração SSR de um contrato já revisado.
A prévia padrão mostra o diff. Use JSON para registrar pendências por arquivo.
A aplicação exige uma pasta nova fora da origem.

Na raiz do clone, com dependências instaladas e a CLI compilada em release,
experimente a [receita](../../tests/fixtures/migrate-sqlite/recipe.json) e o
[adaptador](../../tests/fixtures/migrate-sqlite/actions.ts). Em Bash, use
uma pasta temporária nova. O exemplo só gera o código.

```bash
RR="$PWD"
P="$RR/tests/fixtures/migrate-sqlite"
OUT=$(mktemp -d)
"$RR/target/release/oxact" migrate "$P/next" --recipe "$P/recipe.json" --link "$RR" --json
"$RR/target/release/oxact" migrate "$P/next" --recipe "$P/recipe.json" --link "$RR" --out "$OUT/piloto"
```

Com `--link`, instale com pnpm na pasta gerada. Se o tsconfig já usa
`noEmit: true`, o migrador habilita imports com extensão TypeScript quando a
opção está ausente. `--dry-run` cancela a gravação mesmo junto de `--out`.
A receita recusa `--write` e `--rsc`. A migração comum continua aceitando
`--write`. O destino de `--out` deve ser novo e fora da origem.
O piloto foi testado com duas contas, login, notas privadas, navegação,
saída e reinício, com SQLite previamente preparado. Esse teste não cobre
todos os formatos de autenticação ou migração de dados.

O JSON traz `version` 1, `files` (caminhos relativos com SHA-256 de cada texto
UTF-8 da origem), os caminhos `page`, `store` e `actions`, o destino local
`redirect`, a versão de `zod` e `adapter`, SHA-256 de um arquivo `actions.ts`
ao lado do JSON. Revise esse adaptador como código da aplicação. Ele define
as permissões, a verificação de senha, a criação e o fim da sessão, os
schemas e as escritas parametrizadas. O hash detecta mudanças após a revisão.
Ele não autentica o autor. Use somente projetos e receitas confiáveis.

O conversor atende uma página TSX privada com `await owner()`, uma consulta
SQLite de uma coluna por usuário e uma lista textual. Gera a policy de
autenticação, o loader dinâmico por sessão e a página síncrona. Substitui
as actions pelo adaptador e retira o módulo de armazenamento legado da cópia.
Requer que a revisão confirme que nenhum outro módulo depende dele, que a
identidade é equivalente e que não se perdeu uma restrição adicional por
papel. Não há DDL nem transferência de cookies. Configure DATABASE_URL e
o segredo do servidor fora do build.

Use uma cópia limpa sem credenciais, bancos ou saídas anteriores. Mudanças
na lista de arquivos, no conteúdo ou no adaptador bloqueiam a aplicação.
Leia `entries` e confira `write` e o código de saída. Não regenere hashes para
contornar uma divergência. Revise o contrato e repita os testes de duas contas.
