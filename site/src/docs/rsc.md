---
titulo: Server Components (opcional)
descricao: React Server Components só no sentido servidor → cliente, com rsc true. Só o que é "use client" vai ao navegador; as actions continuam JSON validado em Rust.
---

O modo padrão do Oxact é SSR: a página roda no servidor e no navegador, e os dados vêm do loader. Server Components são um modo do app inteiro, desligado até você optar.

Com ele ligado, layouts e páginas rodam só no servidor. O navegador baixa JavaScript apenas dos arquivos com `"use client"`. Uma página sem nenhum deles sai sem JS.

As actions não mudam: continuam sendo JSON, e o Rust confere origem, sessão, permissão, limite e formato antes do seu código.

## Ligar

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  rsc: true,
});
```

Ou no plugin: `oxact({ rsc: true })` (vence a config). A flag vale para o app todo; sem ela, nada desse modo entra no bundle. Sem cache, gerar a página custa mais CPU do que o SSR: veja os números em [Benchmarks](benchmarks).

O `npm run build`, o `npm start`, o executável único e o `npm run dev`
funcionam do mesmo jeito. No build, os dois grafos de módulos (o dos Server
Components, com a condição `react-server`, e o do SSR) viram um arquivo só, no
mesmo snapshot do V8.

## Server e Client Components

Todo arquivo de `app/` é um Server Component, a menos que comece com
`"use client"`. Server Components podem ser `async` e buscar dados direto;
não têm estado, efeitos nem handlers.

:::abas
```tsx app/page.tsx
import { Suspense } from "react";
import { Contador } from "./_components/contador";

async function Lista() {
  const itens = await db.query("select nome from produtos");
  return <ul>{itens.map((i) => <li key={i.nome}>{i.nome}</li>)}</ul>;
}

export default async function Page() {
  return (
    <main>
      <Contador />
      <Suspense fallback={<p>carregando…</p>}>
        <Lista />
      </Suspense>
    </main>
  );
}
```
```tsx app/_components/contador.tsx
"use client";

import { useState } from "react";

export function Contador() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
```
:::

Só o `Contador` vai ao navegador. A `Lista` e a página chegam prontas: o HTML
para a primeira carga e o Flight (o formato do React) para a hidratação, que
vai inline no próprio HTML, sem segunda requisição.

As props de um Client Component passam pelo Flight: valores JSON, `Date`,
`Map`, `Set`, elementos React e promises. Funções não passam (nem actions: o
Client Component importa a action direto, veja abaixo).

:::nota Página sem JS
Uma página sem nenhum Client Component no caminho (nem nos layouts) sai sem o
runtime do React e sem o Flight inline. O `Link` é um Client Component: um
layout com `<Link>` faz as páginas dele levarem JS, para a navegação no cliente.
:::

## O que vem do `@oxact/client`

Num Server Component, `@oxact/client` traz uma versão própria:

| API | Em Server Components |
|---|---|
| `notFound()`, `redirect()`, `forbidden()`, `unauthorized()` | Funcionam direto. |
| `Link`, `Script` | Client Components (pode usar normalmente). |
| `useRouter`, `usePathname`, `useParams`, `useSearchParams`, `useSession`, `useNonce` | Só dentro de Client Components. |
| `<Image>` | Sem JS: o mesmo `<img>` com `srcset`; o preload de `priority` vai como dica do React. Com `placeholder="blur"`, vira um Client Component (o placeholder sai quando a imagem carrega). |
| `googleFont`, `localFont` | Iguais. |
| `<Cached>` | Só subárvore de servidor (veja abaixo). |
| `headers()`, `cookies()` | `@oxact/server/headers`, também em Server Components `async`. Quem lê deixa a página dinâmica. |

## Loaders, metadata e status

O `page.server.ts` continua valendo. O `loader` roda antes do Flight: o status
(404, 401/403) e os redirects saem antes do primeiro byte, e o ISR sabe da
página. `metadata`, `generateMetadata` e `viewport` funcionam como no SSR.

```ts app/artigo/[id]/page.server.ts
import { notFound, redirect, type LoaderArgs } from "@oxact/client";

export async function loader({ params }: LoaderArgs) {
  const artigo = await buscar(String(params.id));
  if (!artigo) notFound();
  if (artigo.movido) redirect(artigo.movido);
  return artigo;
}
```

A página recebe o resultado em `data`, como antes.

### Sinais dentro de um Server Component

| Onde | O que acontece |
|---|---|
| No `loader` | 404/redirect/401/403 antes do primeiro byte. |
| Num Server Component fora de `<Suspense>` | O mesmo: o status ainda não saiu. |
| Num Server Component dentro de `<Suspense>` (ou num `loading.tsx`) | O status (200) já saiu: o navegador mostra o `not-found`, o `forbidden` ou o `unauthorized` no lugar do trecho, e o `redirect` vira navegação no cliente. Sem JS na página, o trecho fica com o fallback. |

## `error.tsx` e `loading.tsx`

`loading.tsx` é um Server Component: vira o fallback do `<Suspense>` da rota.
`error.tsx` precisa de `"use client"` (o `reset` roda no navegador). Sem a
diretiva, ele ainda mostra o erro do servidor (500), mas não trata erros no
navegador, e o dev avisa.

Um `error.tsx` faz as páginas abaixo dele levarem o runtime do cliente.

## Navegação

Com JS na página, o `Link` e o `useRouter()` buscam o Flight da próxima rota em
`GET /_oxact/rsc/<caminho>`. A requisição passa pelos `redirects` da
config, pelo `proxy.ts` e pelas policies, como a página:

- redirect: o router segue no cliente;
- policy que nega (401/403): a página especial;
- rewrite ou resposta do proxy: a navegação de verdade.

Depois de uma action, a rota atual é pedida de novo (o mesmo `refresh()`).

## Actions

`"use server"` continua o modelo de sempre (veja [Server actions](actions)): o
módulo vira stubs que fazem `POST` de JSON para `/_oxact/action/<id>`, e o
Rust valida CSRF, sessão, policy, rate limit e o schema antes do JS.

```tsx app/_components/curtir.tsx
"use client";

import { curtir } from "../actions";

export function Curtir() {
  return <button onClick={() => curtir({ quantas: 1 })}>curtir</button>;
}
```

:::aviso Server Functions em Flight não existem
`"use server"` dentro de uma função (a action inline do Next) é erro de build, e
o formulário sem JS do Next (`$ACTION_ID`) não é aceito. O servidor não tem
decoder de Flight: `decodeReply`, `decodeAction` e `decodeFormState` são
trocados por stubs no build, que falha se o código deles sobrar.
:::

### Formulários sem JS

`<form action={minhaAction}>` dentro de um Client Component funciona sem
JavaScript, como no SSR (veja [Formulários](actions#formularios)): o navegador manda o
formulário para a página, o Rust reconhece o `$ACTION_ID_` de uma action
conhecida, passa pelo portão (origem, sessão, policy, rate limit, upload) e
responde 303 ou renderiza a página de novo com o estado do `useActionState`.
O servidor não lê Flight em nenhum desses passos. Num Server Component, a
action não passa como prop: o formulário fica num Client Component.

## Cache

- **ISR** (`export const cache`) guarda o HTML e o payload da navegação com as mesmas tags; `revalidateTag` invalida os dois. Veja [Cache](cache#isr).
- **SSG** pré-renderiza os dois no build. Com `--static`, a navegação no cliente recarrega a página. Veja [Páginas estáticas](ssg).
- **`<Cached>`** não aceita Client Component dentro: em dev é erro; em produção o trecho sai sem cache, com aviso.

## Segurança

O servidor não aceita o payload de Server Components (Flight) vindo do navegador: o RSC aqui é **só servidor → cliente** (`docs/adr/0014-react-server-components.md`). É na leitura desse payload que estavam as falhas de execução remota do Next (React2Shell, GHSA-xqc2).

| Requisição | Resposta |
|---|---|
| `PUT`/`DELETE`/`PATCH` numa página | 405, antes de qualquer JS |
| `POST` numa página que não seja um formulário de action (`text/x-component`, formulário sem `$ACTION_ID_` ou com `$ACTION_REF_`) | 405, sem ler o resto do corpo |
| `POST` em `/_oxact/rsc/...` | 405 |
| Action com `text/x-component` ou `multipart/form-data` | 415 |
| `GET /_oxact/rsc/...` sem o header do router | 400 |

O `content-type` do Flight (`text/x-component`) é decidido pelo Rust. O Flight
inline leva o nonce da CSP.

## Dev

`npm run dev` roda os dois grafos no mesmo isolate. Editar um Server
Component atualiza a página sem recarregar e sem perder o estado dos Client
Components; editar um Client Component passa pelo Fast Refresh.

## Limites

- O modo é do app inteiro; não dá para misturar rotas RSC e SSR.
- Rotas paralelas (`@slot`) funcionam, mas sem interceptação (`(.)`) e sem a
  memória do slot na navegação: o link abre a página cheia e o slot sem
  página volta ao `default` ([rotas paralelas](rotas-paralelas#no-modo-rsc)).
- Sem o preload automático de fontes, sem o CSS inline com teto e sem a imagem
  `priority` no header `Link` (as dicas vão pelo React, no `<head>`).
- Linhas binárias do Flight (typed arrays, `Blob`) não vão no payload inline.
- Consulte o [orçamento potencial](so-o-necessario) e confira a rede na rota renderizada.
- O build sem Node (ADR-0010) não tem o modo RSC.
- Custa CPU: gerar Flight e HTML é mais caro que o SSR, sobretudo em páginas
  com muito conteúdo. Para páginas assim, use cache. Os números estão em
  [Benchmarks](benchmarks).

## Navegação e ações

O cliente reutiliza um prefetch por menos de 10 segundos. Ao receber outro com 16 entradas, limpa o mapa. Isso não cancela transferências em andamento. Uma action bem-sucedida descarta os prefetches e busca novamente a rota ou segue o redirecionamento. O custo é uma possível requisição adicional.

No exemplo `examples/rsc`, abra `/filtro` em produção. Use Tab, digite “uva” e confira “1 de 3” em `role="status"`. Acione “Limpar filtro” com Enter e verifique os três itens sem recarregar. Compare o JS com `/estatica`.
