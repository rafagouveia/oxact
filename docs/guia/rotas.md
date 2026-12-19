# Rotas e páginas

Cada pasta em `app/` é um segmento da URL; `page.tsx` torna a pasta uma rota.

| Arquivo | Papel |
|---|---|
| `layout.tsx` | Envolve as rotas da pasta e das subpastas. O da raiz renderiza `<html>`. Pode exportar `policy`. |
| `page.tsx` | A página. Recebe `{ params, searchParams, data }`. |
| `page.server.ts` | Só no servidor: `loader`, `cache`, `hydrate`, `policy`, `metadata`/`generateMetadata`. |
| `route.ts` | Route handler: `GET`, `POST`… com `Request`/`Response` ([guia](route-handlers.md)). Não convive com `page.tsx` na mesma pasta. |
| `loading.tsx` | Fallback de Suspense enquanto a página carrega. |
| `error.tsx` | Erro da pasta: recebe `{ error, reset }`. Vale no SSR (500) e no navegador. |
| `not-found.tsx` | Página 404 (na raiz). |
| `forbidden.tsx`, `unauthorized.tsx` | Páginas 403 e 401 (na raiz). |
| `global-error.tsx` | Erro quando nem o layout raiz renderiza; desenha `<html>` (na raiz). |
| `proxy.ts` | Roda antes da rota, só nos caminhos do `matcher` ([guia](proxy.md)). Na raiz de `app/`. |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | `/sitemap.xml`, `/robots.txt`, `/manifest.webmanifest` ([guia](metadata.md)). |

| Pasta | URL |
|---|---|
| `tarefas/[id]` | `/tarefas/42` → `params.id = "42"` |
| `docs/[...slug]` | `/docs/a/b` → `params.slug = ["a", "b"]` |
| `docs/[[...slug]]` | também `/docs` (então `docs/page.tsx` junto é erro de build) |
| `(marketing)/precos` | `/precos` (grupo não entra na URL) |
| `_components` | não vira rota (pasta privada) |

## Navegação

```tsx
import { Link, useRouter, usePathname, useParams, useSearchParams } from "@oxact/client";

<Link href="/tarefas/1">Abrir</Link>       // sem recarregar; prefetch ao passar o mouse
const router = useRouter();                 // push, replace, back, prefetch, refresh
```

Duas rotas que casam as mesmas URLs são erro de build, com os dois arquivos na
mensagem: `[id]` e `[slug]` na mesma pasta, ou `docs/page.tsx` com
`docs/[[...slug]]/page.tsx` (o catch-all opcional também casa `/docs`).

## Rotas tipadas

O plugin gera `.oxact/routes.d.ts` (inclua `.oxact/*.d.ts` no
`tsconfig`): `Link href`, `router.push`/`replace`/`prefetch`, `redirect()` e
`<Form action>` aceitam só rotas do app (com query ou `#hash`) ou endereços
externos; `PageProps<"/tarefas/[id]">` tipa `params` e infere `data` do
`loader`. `usePathname()` devolve uma rota; `href("...")` aceita um destino
montado em tempo de execução. Regravado no dev quando uma rota muda e em todo
build; `oxact({ typedRoutes: false })` desliga. Teste:
`tests/unit/typed-routes.test.mjs` (um `tsc` que falha com rota errada).

## Status e redirecionamento

```ts
import { forbidden, notFound, redirect, unauthorized } from "@oxact/client";

notFound();            // 404 com app/not-found.tsx
forbidden();           // 403 com app/forbidden.tsx
unauthorized();        // 401 com app/unauthorized.tsx
redirect("/entrar");   // 307 no servidor; replace na navegação do cliente
```

Funcionam no componente e no `loader`, inclusive dentro de `loading.tsx`.

## Quem pode ver: `policy`

```ts
// app/admin/layout.tsx (ou page.server.ts, ou route.ts)
export const policy = { type: "roles", roles: ["admin"] };
```

Checada **no Rust antes de qualquer JS da rota**, na carga, na navegação no
cliente (`/_oxact/data`) e nos route handlers. Sem sessão: 401 (ou
`redirect`, se a policy tiver `redirect: "/entrar"`); sem o papel: 403. Vale
para a subárvore, e as policies se somam do layout raiz até a rota. Os tipos
são os das actions: `public`, `authenticated` e `roles`.

## Erros no SSR

Um erro no `loader` ou na renderização vira 500 com o `error.tsx` mais próximo
da página, dentro dos layouts de cima. Se ele (ou o layout em volta) também
falhar, vale o de cima, depois `global-error.tsx` e, por fim, uma página neutra
do framework. Em produção, `error.message` é genérico e `error.digest`
identifica o erro no log; em dev, a mensagem é a real. As páginas padrão do
404, 401, 403 e 500 têm texto neutro em inglês: troque criando o arquivo.

## Metadados

```ts
export const metadata = { title: { default: "Loja", template: "%s · Loja" }, openGraph: { siteName: "Loja" } };
```

Em `layout.tsx`, `page.tsx` e `page.server.ts`, com `generateMetadata` para
os dados da requisição. O nível mais fundo troca cada chave inteira. Detalhes
em [metadata](metadata.md).

## Página sem JS

```ts
// page.server.ts
export const hydrate = false;
```

A página sai só com HTML e CSS. Bom para páginas de conteúdo e marketing.
