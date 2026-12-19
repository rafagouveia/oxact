# Server Components

React Server Components só no sentido servidor → cliente, com rsc true. Só o que é "use client" vai ao navegador; as actions continuam JSON validado em Rust.

Nesta página você liga os React Server Components (RSC) num app. Layouts e
páginas passam a rodar só no servidor, e o navegador recebe o resultado pronto
e o JS dos componentes marcados com `"use client"`. Uma página sem nenhum deles
sai sem JS.

O oxact faz RSC **só no sentido servidor → cliente** ([ADR-0014](../adr/0014-react-server-components.md)).
O servidor nunca desserializa Flight vindo do navegador, que é onde estavam os
RCE do Next (React2Shell e GHSA-xqc2). As actions continuam como sempre: JSON
validado em Rust antes do JS.

## Ligar

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  rsc: true,
});
```

Ou no plugin: `oxact({ rsc: true })` (vence a config). Sem a flag, o app é
o SSR de sempre e nada do Flight entra no bundle. O modo vale para o app
inteiro.

O `oxact build`, o `oxact start`, o executável único e o `oxact dev`
funcionam do mesmo jeito. No build, os dois grafos de módulos (o dos Server
Components, com a condição `react-server`, e o do SSR) viram um arquivo só, no
mesmo snapshot do V8.

## Server e Client Components

Todo arquivo de `app/` é um Server Component, a menos que comece com
`"use client"`. Server Components podem ser `async` e buscar dados direto;
não têm estado, efeitos nem handlers.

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

Só o `Contador` vai ao navegador. A `Lista` e a página chegam prontas: o HTML
para a primeira carga e o Flight (o formato do React) para a hidratação, que
vai inline no próprio HTML, sem segunda requisição.

As props de um Client Component passam pelo Flight: valores JSON, `Date`,
`Map`, `Set`, elementos React e promises. Funções não passam (nem actions: o
Client Component importa a action direto, veja abaixo).

> **Nota: Página sem JS**
>
> Uma página sem nenhum Client Component no caminho (nem nos layouts) sai sem o
> runtime do React e sem o Flight inline. O `Link` é um Client Component: um
> layout com `<Link>` faz as páginas dele levarem JS, para a navegação no cliente.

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

O cliente aproveita uma resposta pré-carregada por menos de 10 segundos.
Ao receber outro prefetch com 16 entradas no mapa, limpa o conjunto. O prazo
é verificado no uso. A limpeza não cancela transferências em andamento.
Depois de uma action bem-sucedida, o cliente descarta os prefetches e pede a
rota de novo ou segue o redirect. Isso pode aumentar o tráfego e evita
reutilizar dados anteriores à mutação.

## Actions

`"use server"` continua o modelo de sempre (veja [Server actions](actions-e-seguranca.md)): o
módulo vira stubs que fazem `POST` de JSON para `/_oxact/action/<id>`, e o
Rust valida CSRF, sessão, policy, rate limit e o schema antes do JS.

```tsx app/_components/curtir.tsx
"use client";

import { curtir } from "../actions";

export function Curtir() {
  return <button onClick={() => curtir({ quantas: 1 })}>curtir</button>;
}
```

> **Aviso: Server Functions em Flight não existem**
>
> `"use server"` dentro de uma função (a action inline do Next) é erro de build, e
> o formulário sem JS do Next (`$ACTION_ID`) não é aceito. O servidor não tem
> decoder de Flight: `decodeReply`, `decodeAction` e `decodeFormState` são
> trocados por stubs no build, que falha se o código deles sobrar.

### Formulários sem JS

`<form action={minhaAction}>` dentro de um Client Component funciona sem
JavaScript, como no SSR (veja [Formulários e upload](formularios-e-upload.md)): o navegador manda o
formulário para a página, o Rust reconhece o `$ACTION_ID_` de uma action
conhecida, passa pelo portão (origem, sessão, policy, rate limit, upload) e
responde 303 ou renderiza a página de novo com o estado do `useActionState`.
O servidor não lê Flight em nenhum desses passos. Num Server Component, a
action não passa como prop: o formulário fica num Client Component.

## Cache

- **ISR**: `export const cache` no `page.server.ts` vale para o HTML e para o
  Flight da navegação, cada um na sua entrada, com as mesmas tags.
  `revalidateTag` invalida os dois.
- **SSG**: o `oxact build` pré-renderiza o HTML **e** o Flight das páginas
  estáticas (`cache`, `generateStaticParams`, `dynamic = "force-static"`); os
  dois entram no ISR no boot, e a primeira navegação já é HIT. Com `--static`,
  o site sai sem `/_oxact/rsc`: a navegação no cliente recarrega a página
  (o build avisa).
- **`<Cached>`**: guarda o HTML de uma subárvore só de servidor, síncrona e
  sem hooks. Um Client Component dentro dele não é suportado (exigiria guardar
  Flight e relê-lo no servidor): em dev vira erro; em produção o trecho sai sem
  cache, com aviso no log. O build avisa quando um módulo usa `<Cached>` e
  importa um Client Component.

## Segurança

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

`oxact dev` roda os dois grafos no mesmo isolate. Editar um Server
Component atualiza a página sem recarregar e sem perder o estado dos Client
Components; editar um Client Component passa pelo Fast Refresh.

## Limites

- O modo é do app inteiro; não dá para misturar rotas RSC e SSR.
- Rotas paralelas (`@slot`) funcionam, mas sem interceptação (`(.)`) e sem a
  memória do slot na navegação: o link abre a página cheia e o slot sem
  página volta ao `default` ([rotas paralelas](rotas-paralelas.md#no-modo-rsc)).
- Sem o preload automático de fontes, sem o CSS inline com teto e sem a imagem
  `priority` no header `Link` (as dicas vão pelo React, no `<head>`).
- Linhas binárias do Flight (typed arrays, `Blob`) não vão no payload inline.
- O [orçamento](so-o-necessario.md) inclui grupos de cliente potenciais.
  Em produção, `hydrate = false` evita criar o segundo ramo de Flight inline.
  No automático o ramo é mantido para componentes tardios em Suspense.
  A fronteira interna é reconhecida pela identidade do módulo e da exportação.
  Um componente do app chamado RouteBoundary continua pedindo JS.
- O build sem Node (ADR-0010) não tem o modo RSC.
- Custa CPU: gerar Flight e HTML é mais caro que o SSR, sobretudo em páginas
  com muito conteúdo. Para páginas assim, use cache. Os números estão no
  [guia de desempenho](../BENCHMARKS.md#server-components-adr-0014).

## Teste com teclado

Em [examples/rsc](../../examples/rsc/app/filtro/page.tsx), abra /filtro em
produção. Use Tab até “Filtrar frutas”, digite “uva” e confira “1 de 3” em
`role="status"`. Use Tab e Enter em “Limpar filtro”. Os três itens voltam sem
recarregar. Compare com /estatica em visita fria. Esses testes cobrem rótulo,
foco, teclado e atualização de conteúdo. Verifique também o anúncio em um
leitor de tela do público-alvo.
