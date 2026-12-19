---
titulo: Migrar do Next
descricao: Os três passos do codemod migrate, o que muda no modelo e as convenções de arquivo.
---

Para projetos com App Router, `migrate` propõe mudanças nos imports e nas rotas. A prévia mostra o diff. Ao aplicar, leia `MIGRACAO.md` e teste os fluxos de acesso e gravação de dados.

A maior mudança é onde ficam os dados. Uma página que buscava dados assim:

```tsx app/blog/[slug]/page.tsx (Next)
export default async function Post({ params }) {
  const { slug } = await params;
  const post = await getPost(slug);
  return <h1>{post.titulo}</h1>;
}
```

passa a receber os dados prontos. O loader mora em `page.server.ts`, um arquivo que o navegador não importa:

:::abas
```tsx app/blog/[slug]/page.tsx
export default function Post({ data }) {
  return <h1>{data.post.titulo}</h1>;
}
```
```ts app/blog/[slug]/page.server.ts
export async function loader({ params }) {
  const post = await getPost(params.slug);
  return { post };
}
```
:::

Revise a separação de dados e a UI em cada página. Se você prefere manter as páginas `async`, use `--rsc`: elas viram [Server Components](rsc), que são opcionais no Oxact.

## Em três passos

1. Prepare o [clone](instalacao) e compile os pacotes. Na raiz do Oxact, aponte para o app Next.js em uma pasta irmã.
2. Rode a prévia e leia as pendências. Com `--json`, uma ferramenta pode ler o relatório por arquivo.
3. Gere uma cópia com `--out` em uma pasta nova fora da origem. Revise `MIGRACAO.md` e as diferenças. Use pnpm para instalar com `--link`.

```bash
$ oxact migrate ../next-app --link "$PWD"
$ oxact migrate ../next-app --link "$PWD" --out ../pilot
```

A migração comum aceita `--write` na origem e `--rsc` para o modo do app inteiro. `--dry-run` impede gravação mesmo com `--out`. Um bloqueio exige revisão. Confira as [flags da CLI](cli).

## Receita para uma rota privada

No piloto SSR, uma página com `await owner()`, lista textual e uma consulta SQLite de uma coluna por usuário ganhou loader por sessão, política de autenticação e página síncrona. As ações vieram de um adaptador revisado. O exemplo abaixo testa a geração com a fixture do clone em Bash.

```bash
ROOT="$PWD"
P="$ROOT/tests/fixtures/migrate-sqlite"
OUT=$(mktemp -d)
oxact migrate "$P/next" --recipe "$P/recipe.json" --link "$ROOT" --json
oxact migrate "$P/next" --recipe "$P/recipe.json" --link "$ROOT" --out "$OUT/piloto"
```

A receita exige `--out` para aplicar e recusa `--write` e `--rsc`. Confira `recipe.json` e `actions.ts` antes de usá-los. Os hashes detectam alterações nos arquivos revisados. A procedência do código, as permissões, as senhas, o esquema e a preparação do banco continuam sob sua responsabilidade. A CLI não migra os dados.

Valide duas contas em sessões separadas. Crie uma nota por conta, navegue, saia e reinicie o app. Verifique o conteúdo permitido no HTML e a ausência de reutilização do cache privado. O piloto cobriu esse fluxo específico.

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
| `"use cache"` em função `async` ou componente | fica: é nativo ([`"use cache"`](cache#use-cache)); `cacheLife`/`cacheTag` passam para `@oxact/server/cache`. No topo do arquivo, numa função interna, `"use cache: private"` ou lendo `cookies()` lá dentro: edição manual (erro de build aqui) |
| `export const experimental_ppr = true` | `export const ppr = true` no `page.server.ts` ([PPR](ppr)); no modo RSC, PPR é erro de build (edição manual) |
| `template.tsx` sem `layout.tsx` na pasta | `layout.tsx` |
| `@slot` sem `default.tsx` | o `default.tsx` que falta (obrigatório, como no Next 16) |
| `app/[lang]` + middleware de `Accept-Language`, ou `i18n` no `next.config` | `i18n` no `oxact.config.ts` (negociação em Rust); o middleware que só negociava sai |
| `app/favicon.ico`, `app/icon.png`, `opengraph-image.png` | `public/` (os ícones pedem a tag no `metadata`) |
| `package.json` | scripts `dev/build/start`, sem `next` e `eslint-config-next`, com `@oxact/*`, `vite` e `@vitejs/plugin-react` |
| `tsconfig.json`, `next-env.d.ts` | sem o plugin `next`; `oxact-env.d.ts` e as rotas tipadas (`.oxact/*.d.ts`) |
| (nada) | `vite.config.ts` com `nextCompat()`, `react()`, `oxact()` e os `paths` do tsconfig (`@/*`) |

Uma página que busca dados no servidor:

:::abas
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
```tsx app/blog/[slug]/page.tsx (Oxact)
import type { Data } from "./page.server";

export default function PostPage({ data }: { data: Data }) {
  const { post } = data;
  return <h1>{post.titulo}</h1>;
}
```
```ts app/blog/[slug]/page.server.ts (Oxact)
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
:::

O loader é o mesmo código que estava na página. Os dados chegam à página por JSON: um `Date` vira string, e `Map`, `Set` e classes não passam.

## O que muda no modelo

- **Server Components.** Por padrão o Oxact faz SSR com hidratação: páginas e componentes rodam no servidor e no navegador. Componente `async` não funciona nesse modo; o codemod converte a página `async` em loader e aponta os outros (layouts e componentes `async`) como edição manual. Com `--rsc`, o codemod deixa as páginas `async` como estão e grava `rsc: true` no `oxact.config.ts` (veja [Server Components](rsc)). No modo RSC, as fontes chegam pelo CSS da rota, ainda sem `<link rel="preload">`.
- **`"use client"`** continua valendo: só marca o que vai ao navegador no modo RSC; no SSR não muda nada.
- **Cache.** O `fetch` não tem cache implícito (`next: { revalidate, tags }` é ignorado e o relatório aponta). Cache de página é o `cache` do `page.server.ts`; de trecho, `<Cached>`; de dados, `cache.wrap`. `revalidateTag(tag, "max")` invalida na hora (o perfil é ignorado). Veja [Cache e ISR](cache).
- **`process.env` no servidor** não existe em tempo de execução. `NEXT_PUBLIC_*` e o `env` do `next.config` são trocados no build pelo `nextCompat()`, como no Next. Outras variáveis aparecem no relatório.
- **Proxy.** O `app/proxy.ts` não roda para arquivos estáticos (`/assets`, `public/`). O matcher roda em Rust, sem lookahead: o clássico `/((?!api|_next/static|...).*)` vira um teste em JS no começo do proxy, com o mesmo significado.
- **`params` e `searchParams`.** O Oxact entrega `params` como objeto e `searchParams` como `URLSearchParams`. O codemod embrulha as props da página, do layout, do `generateMetadata` e do loader com `nextPageProps()` (de `@oxact/next/page`): os dois viram promises já resolvidas que também são os próprios objetos, então `await params`, `use(searchParams)` e `params.slug` (Next 14) funcionam.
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
- **`server-only`** vira um módulo vazio no servidor e um erro no bundle do navegador (no Oxact o `page.tsx` também vai ao navegador: o acesso a dados fica no `page.server.ts`).

O plugin fica fora do `@oxact/vite`: quem não vem do Next não paga nada por ele.

## Convenções de arquivo

| No Next | No Oxact |
|---|---|
| `layout`, `page`, `loading`, `error`, `not-found`, `global-error`, `route` | iguais |
| `forbidden.tsx`, `unauthorized.tsx` | iguais (sem a flag `authInterrupts`) |
| `template.tsx` | vira `layout.tsx` se a pasta não tiver um (não remonta na navegação); com os dois, edição manual |
| `@slot`, `default.tsx`, `(.)`, `(..)`, `(..)(..)`, `(...)` | iguais ([rotas paralelas](rotas-paralelas)); o codemod cria o `default.tsx` que faltar. Interceptação só dentro de um slot; no modo RSC, o link abre a página cheia |
| `middleware.ts` / `proxy.ts` na raiz | `app/proxy.ts` |
| `generateMetadata`, `generateStaticParams`, `revalidate`, `dynamic` no `page.tsx` | no `page.server.ts` (o codemod move); `revalidate` vira `cache` |
| `revalidate`/`dynamic` no `layout.tsx` | por página no Oxact: edição manual |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | iguais, na raiz de `app/` |
| `favicon.ico`, `icon.png`, `opengraph-image.png` | em `public/`; os ícones e a imagem OG pedem a entrada no `metadata` |
| `opengraph-image.tsx`, `icon.tsx` (gerados) | não suportado: gere a imagem no build |
| `instrumentation.ts` | edição manual (OpenTelemetry nativo, configurado por variáveis) |
| `pages/` | não suportado (só App Router) |

## `next.config` → `oxact.config.ts`

O codemod avalia o `next.config` como o Next (a função recebe a fase, `redirects()` pode ser async) e grava o resultado:

| Campo do Next | No Oxact |
|---|---|
| `redirects`, `rewrites`, `headers` | iguais no `oxact.config.ts`, aplicados em Rust; rewrite para fora do app (proxy reverso) vira edição manual |
| `images.remotePatterns`, `deviceSizes`, `imageSizes`, `formats`, `qualities`, `minimumCacheTTL`, `unoptimized` | iguais em `images`; `images.domains` vira `remotePatterns` |
| `trailingSlash` | igual |
| `env` | `nextCompat({ env })` no `vite.config.ts` |
| `output: "standalone"` | `npm run build:binary` (um executável com tudo) |
| `output: "export"` | `npm run build -- --static out` |
| `compress: false` | `server: { compression: false }` |
| `i18n` (Pages Router) | `i18n` no `oxact.config.ts`, com `cookie: "NEXT_LOCALE"`; as páginas vão para `app/[lang]/` (edição manual) |
| `basePath` | não suportado: bloqueia |
| `poweredByHeader`, `reactStrictMode`, `typedRoutes`, `experimental`, `webpack`... | ignorados, com o motivo no relatório |

Campo desconhecido vira aviso, nunca erro.

## i18n: `[lang]`, middleware e `NEXT_LOCALE`

No App Router, o i18n do Next é uma pasta `app/[lang]` e um middleware que lê o `Accept-Language` (e o cookie `NEXT_LOCALE`) e redireciona para `/<locale>/...`. No Oxact, isso é o `i18n` do [`oxact.config.ts`](i18n), feito em Rust antes do proxy. O codemod:

- acha o `app/[lang]` (ou `[locale]`, que vira `param: "locale"`) e os `locales`/`defaultLocale` no middleware ou no arquivo que ele importa (o `i18n-config.ts` do exemplo da Vercel);
- grava `i18n` com `prefixDefault: true`: no padrão do middleware, todo caminho leva o prefixo, inclusive o do idioma padrão;
- **remove o middleware** quando ele só negociava o idioma, com aviso no relatório. Se ele faz mais (auth, headers), fica como `app/proxy.ts`, e a parte do idioma deixa de rodar (o caminho já chega com o locale);
- as rewrites ficam como estão: um caminho sem rota que uma rewrite `afterFiles` ou `fallback` atende segue sem o prefixo do locale (o i18n só leva ao `/<locale>/...` o que é de `[lang]` ou o que nada atende).

**`NEXT_LOCALE`.** O Oxact guarda a preferência no cookie `OXACT_LOCALE`. Para os usuários não perderem a escolha, o codemod grava `i18n.cookie: "NEXT_LOCALE"` sempre que o app usava o cookie (e sempre no `i18n` do Pages Router, que o lia sozinho). O código que grava o cookie (um route handler, uma action) continua igual.

## A tabela de cada API

A situação de cada API do `next/*` (compatível, com diferenças ou não suportada) está em [APIs do Next](next-api). Consulte quando o build apontar um símbolo.

## Uma migração de verdade

O teste `tests/migrate/run.mjs` (no CI) migra dois apps (o primeiro nos dois modos) e confere as páginas no navegador:

| App | Arquivos alterados | Codemod | Build | Edições manuais |
|---|---|---|---|---|
| `tests/migrate/next-blog` (Next 16.4: App Router, `Link`, `useRouter`, `next/image`, `next/font`, route handler, middleware, metadata, `generateStaticParams`, `next/dynamic`, `next/script`, `unstable_cache`, `@modal/(.)foto/[id]`, `[lang]` com middleware de idioma) | 33 | 0,04 s | 5,7 s | 1 (o script `next lint`) |
| o mesmo, com `--rsc` (páginas `async` como Server Components) | 31 | 0,03 s | 5,2 s | 1 |
| `benchmarks/next-app` (o app do benchmark) | 11 | 0,02 s | 2,5 s | 0 |

Build com o binário de debug, cache de fontes já cheio. Depois da migração, o teste confere: o loader de cada página, `generateMetadata` com `title.template`, o 404 do `not-found.tsx`, o redirect do proxy (ex-middleware), os redirects e rewrites da config, o route handler com `NextResponse.cookies`, `sitemap.xml` e `robots.txt`, a navegação no cliente pelo `Link` e pelo `useRouter().push`, o `next/dynamic` com `ssr: false`, o script inline do `next/script` (uma vez só), a foto aberta no `@modal` e fechada pelo voltar (no RSC, a página cheia), o redirect do idioma pelo `Accept-Language` e pelo cookie `NEXT_LOCALE` e a fonte do Google aplicada, sem erros no console nem violação de CSP. Por fim, o layout e a busca voltam a importar `next/*` direto, e o build com só o `nextCompat()` passa pelas mesmas verificações.

## Fora do escopo

- **Pages Router** (`pages/`, `next/router`, `next/head`, `getServerSideProps`).
- **Interceptação no modo RSC**, `@slot` dentro de `@slot` e `route.ts` num slot ([rotas paralelas](rotas-paralelas)).
- **`basePath`** do `next.config`, e as páginas do `i18n` do Pages Router (precisam ir para `app/[lang]`).
- **Imagens OG geradas** (`next/og`, `opengraph-image.tsx`).
- **CSS-in-JS em runtime** (styled-components, Emotion: dependem de `useServerInsertedHTML`).
- **A flag `cacheComponents`**: o `"use cache"` é nativo sem flag, e o PPR é por página (`ppr = true`); `"use cache"` no topo do arquivo e `"use cache: private"` não existem.
- **`userAgent()`**, `geo` e `ip` do `NextRequest`.
