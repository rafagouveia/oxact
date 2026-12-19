---
titulo: Rotas
descricao: Como as pastas de app/ viram URLs, a prioridade entre rotas, layouts, estados de carregamento e erro, quem pode ver cada rota, navegação e metadados.
---

Nesta página você aprende a criar rotas com pastas, capturar partes da URL,
aninhar layouts, navegar sem recarregar e responder 404 ou redirecionar.

## Convenções

Cada pasta de `app/` é um segmento da URL. A pasta vira rota quando tem um
`page.tsx`.

| Arquivo | Papel |
|---|---|
| `page.tsx` | A página. Recebe `{ params, searchParams, data }`. |
| `layout.tsx` | Envolve as páginas da pasta e das subpastas. Recebe `{ params, children }`. O da raiz renderiza `<html>`. Pode exportar `policy`. |
| `page.server.ts` | Só no servidor: `loader`, `cache`, `hydrate`, `policy`, `metadata` e `generateMetadata`. |
| `route.ts` | [Route handler](route-handlers): `GET`, `POST`... com `Request` e `Response`. |
| `loading.tsx` | Fallback de Suspense da pasta. |
| `error.tsx` | Fronteira de erro da pasta, no SSR e no navegador. Recebe `{ error, reset }`. |
| `not-found.tsx` | Página 404. Só a da raiz é usada. |
| `forbidden.tsx`, `unauthorized.tsx` | Páginas 403 e 401. Só as da raiz. |
| `global-error.tsx` | Erro quando nem o layout raiz renderiza. Desenha `<html>`. |
| `proxy.ts` | Na raiz de `app/`: roda antes da rota ([proxy](proxy)). |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | Na raiz: `/sitemap.xml`, `/robots.txt` e `/manifest.webmanifest` ([metadata](metadata#sitemap-robots-e-manifest)). |

| Pasta | URL | `params` |
|---|---|---|
| `tarefas/` | `/tarefas` | `{}` |
| `tarefas/[id]/` | `/tarefas/42` | `{ id: "42" }` |
| `docs/[...slug]/` | `/docs/a/b` | `{ slug: ["a", "b"] }` |
| `docs/[[...slug]]/` | `/docs` e `/docs/a/b` | `{ slug: [] }` e `{ slug: ["a", "b"] }` |
| `(marketing)/precos/` | `/precos` | `{}` |
| `_components/` | não vira rota | |

A [estrutura do projeto](estrutura) explica cada arquivo com mais detalhe.

## Teste uma URL

Digite uma URL e veja qual `page.tsx` responde, os `params` e a cadeia de
layouts.

<div data-widget="rotas"></div>

## Rotas dinâmicas

Uma pasta entre colchetes captura um segmento. O nome entre colchetes vira a
chave em `params`, sempre como string:

```tsx app/tarefas/[id]/page.tsx
import type { PageProps } from "@oxact/client";

export default function Tarefa({ params, searchParams }: PageProps) {
  return (
    <main>
      <h1>Tarefa {params.id}</h1>
      <p>Aba: {searchParams.get("aba") ?? "resumo"}</p>
    </main>
  );
}
```

O valor chega decodificado: `/tarefas/caf%C3%A9` dá `params.id = "café"`. O
nome precisa ser um identificador JavaScript (`[id]`, `[slug]`, `[user_id]`).
Para converter e validar o valor, faça isso no loader e chame `notFound()` se
ele não servir.

## Catch-all

`[...nome]` captura um ou mais segmentos, como lista:

```tsx app/docs/[...slug]/page.tsx
import type { PageProps } from "@oxact/client";

export default function Docs({ params }: PageProps) {
  const slug = params.slug as string[];
  return <h1>Docs: {slug.join(" / ")}</h1>;
}
```

`/docs/guia/rotas` dá `slug = ["guia", "rotas"]`. `/docs` sozinho não casa.
O catch-all precisa ser o último segmento: `app/[...slug]/editar/page.tsx`
falha no build.

## Catch-all opcional

`[[...nome]]` também casa com zero segmentos. `/docs` dá `slug = []`.

:::aviso Não combine com uma página na mesma pasta
`app/docs/page.tsx` e `app/docs/[[...slug]]/page.tsx` juntos é erro de build:
o catch-all opcional também responde por `/docs`, e as duas rotas casariam a
mesma URL. Escolha um dos dois. O mesmo vale para `[id]` e `[slug]` na mesma
pasta, e para `page.tsx` e `route.ts` juntos.
:::

## Grupos

Uma pasta entre parênteses organiza rotas sem entrar na URL. O uso comum é dar
um layout próprio a um conjunto de páginas:

```text
app/
├── layout.tsx
├── (marketing)/
│   ├── layout.tsx        # só para /precos e /contato
│   ├── precos/page.tsx   # /precos
│   └── contato/page.tsx  # /contato
└── tarefas/page.tsx      # /tarefas, sem o layout de (marketing)
```

Duas rotas que resultam na mesma URL, como `(a)/precos` e `(b)/precos`, fazem
o build falhar com "rotas em conflito".

## Pastas privadas

Pastas que começam com `_` não viram rota, mesmo que tenham um `page.tsx`. Use
para componentes e código compartilhado: `_components/`, `_db/`, `_lib/`.
Pastas que começam com `.` e `node_modules` também são ignoradas.

Arquivos comuns podem ficar ao lado da página sem pasta privada:
`app/tarefas/nova-tarefa.tsx` não vira rota, porque só os nomes especiais
contam.

## Prioridade entre rotas

Quando mais de uma rota casa com a URL, vence a mais específica. A comparação
é feita segmento a segmento, da esquerda para a direita:

1. estático (`novo`)
2. dinâmico (`[id]`)
3. catch-all (`[...slug]`)
4. catch-all opcional (`[[...slug]]`)

O primeiro segmento diferente decide. Com estas rotas:

```text
app/loja/novo/page.tsx
app/loja/[id]/page.tsx
app/[categoria]/promo/page.tsx
```

| URL | Rota | Por quê |
|---|---|---|
| `/loja/novo` | `loja/novo` | No 2º segmento, estático vence dinâmico. |
| `/loja/7` | `loja/[id]` | Só ela casa. |
| `/loja/promo` | `loja/[id]` | No 1º segmento, `loja` (estático) vence `[categoria]`. |
| `/roupas/promo` | `[categoria]/promo` | Só ela casa. |

Duas rotas com a mesma forma, como `app/[id]/page.tsx` e `app/[slug]/page.tsx`,
fazem o build falhar com "rotas em conflito". Uma barra no fim é ignorada:
`/tarefas/` responde como `/tarefas`.

## Layouts aninhados

Cada pasta pode ter um `layout.tsx`. Uma página fica dentro de todos os layouts
do caminho, da raiz até a pasta dela:

```text
app/layout.tsx                  ← envolve tudo
app/tarefas/layout.tsx          ← envolve /tarefas e /tarefas/[id]
app/tarefas/[id]/page.tsx
```

```tsx app/tarefas/layout.tsx
import { type LayoutProps, Link } from "@oxact/client";

export default function TarefasLayout({ children }: LayoutProps) {
  return (
    <section>
      <aside>
        <Link href="/tarefas">Todas</Link>
      </aside>
      {children}
    </section>
  );
}
```

Todo layout recebe os `params` da rota. Só o layout raiz renderiza `<html>`,
`<head>` e `<body>`.

## Carregamento, erro e 404

Em cada pasta, a ordem é: layout, por fora; dentro dele, a fronteira do
`error.tsx`; dentro dela, o `<Suspense>` do `loading.tsx`; dentro dele, o resto
(subpastas e a página).

```text
<Layout>
  <ErrorBoundary fallback={Error}>
    <Suspense fallback={<Loading />}>
      …subpastas e página
```

Consequências práticas:

- `loading.tsx` aparece enquanto algo abaixo dele suspende (por exemplo um
  componente com `use(promessa)`). No SSR, o fallback sai no primeiro pedaço do
  HTML e o conteúdo chega depois, no mesmo streaming. O loader termina antes
  da renderização, então ele não mostra o `loading.tsx`.
- `error.tsx` não pega erros do `layout.tsx` da mesma pasta. Para isso, use o
  `error.tsx` da pasta de cima.
- `error.tsx` vale também no SSR: um erro no loader ou fora de um `<Suspense>`
  responde `500` com o `error.tsx` mais próximo da página, dentro dos layouts
  de cima. Se ele também falhar, vale o de cima, depois o `global-error.tsx`.
  O navegador hidrata a mesma página, e `reset()` recarrega.
- Em produção, `error.message` é genérico (`Internal Server Error`) e
  `error.digest` é o código que aparece no log do servidor; em dev, a mensagem
  é a real.
- `not-found.tsx` só vale na raiz. Aparece quando nenhuma rota casa ou quando
  algo chama `notFound()`, sempre com status `404`. `forbidden.tsx` e
  `unauthorized.tsx` funcionam igual, com `403` e `401`.
- Sem esses arquivos, o framework mostra páginas neutras, em inglês. Para
  mudar o texto ou o idioma, crie o arquivo.

## Navegação

`Link` é um `<a>` que navega sem recarregar a página:

```tsx
import { Link } from "@oxact/client";

<Link href="/tarefas/1">Abrir</Link>
<Link href="/entrar" replace>Entrar</Link>          {/* substitui a entrada do histórico */}
<Link href="/relatorio" prefetch={false}>Relatório</Link>
```

- Ao passar o mouse ou focar, o `Link` já carrega os módulos da rota. Os dados
  não: eles só são buscados no clique.
- Clique com Ctrl, Cmd, Shift ou Alt, `target` diferente de `_self`,
  `download` e links para outra origem seguem o comportamento normal do
  navegador.
- Na navegação, o cliente carrega os módulos e os dados do loader e só então
  troca a URL e a tela. Depois rola para o topo, ou para o `#hash` da URL.
- Se os dados falharem (status 500, por exemplo), o navegador carrega a URL
  inteira e o servidor responde.

Para navegar pelo código, use os hooks:

```tsx app/_components/busca.tsx
import { useParams, usePathname, useRouter, useSearchParams } from "@oxact/client";

export function Busca() {
  const router = useRouter();
  const pathname = usePathname();           // "/tarefas"
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();   // URLSearchParams

  return (
    <input
      defaultValue={searchParams.get("q") ?? ""}
      onChange={(e) => router.replace(`${pathname}?q=${encodeURIComponent(e.target.value)}`)}
    />
  );
}
```

| Método de `useRouter()` | O que faz |
|---|---|
| `push(href)` | Navega e empilha no histórico. |
| `replace(href)` | Navega e substitui a entrada atual. |
| `back()` | Volta uma entrada (`history.back()`). |
| `prefetch(href)` | Carrega os módulos da rota antes do clique. |
| `refresh()` | Busca de novo os dados da rota atual. |

Depois de toda action bem-sucedida, o framework já chama o equivalente ao
`refresh()`: os dados da página se atualizam sozinhos.

## Rotas tipadas

O plugin do Vite gera `.oxact/routes.d.ts` com a união das rotas de `app/` e os parâmetros de cada uma. Com o arquivo no `tsconfig.json` (o `create-oxact` já inclui), um `href` errado vira erro do `tsc`:

```json tsconfig.json
{ "include": ["app", "vite.config.ts", ".oxact/*.d.ts"] }
```

```tsx
<Link href="/tarefas/1">ok</Link>
<Link href="/tarefa/1">erro: não existe</Link>        {/* Type '"/tarefa/1"' is not assignable… */}
router.push(`/tarefas/${id}?aba=historico`);           // ok: query e #hash são livres
redirect("https://exemplo.com");                       // ok: endereço externo
```

- Valem para `Link href`, `router.push`/`replace`/`prefetch`, `redirect()` e `<Form action>`.
- `PageProps<"/tarefas/[id]">` tipa `params` (`{ id: string }`; catch-all é `string[]`) e infere `data` do `loader` do `page.server.ts` da rota. `PageProps<Dados>` continua funcionando.
- `usePathname()` devolve uma rota do app, então `` `${usePathname()}?q=…` `` também é um destino válido.
- Um destino montado em tempo de execução (vindo de uma API, por exemplo) passa por `href("/qualquer")`, de `@oxact/client`.
- O arquivo é regravado no `npm run dev` quando uma rota é criada ou removida, e em todo build. Não o versione (o `create-oxact` já põe `.oxact/` no `.gitignore`). Para desligar: `oxact({ typedRoutes: false })`.

## `notFound()`, `forbidden()`, `unauthorized()` e `redirect()`

Interrompem a renderização. Funcionam na página, nos componentes dela, no
loader e nos route handlers:

```ts app/tarefas/[id]/page.server.ts
import { type LoaderArgs, notFound, redirect } from "@oxact/client";

export async function loader({ params, session }: LoaderArgs) {
  if (!session) redirect("/entrar");
  const id = Number(params.id);
  if (!Number.isInteger(id)) notFound();
  return { id };
}
```

- `notFound()` responde `404` com o `app/not-found.tsx`.
- `forbidden()` responde `403` com o `app/forbidden.tsx`; `unauthorized()`,
  `401` com o `app/unauthorized.tsx`.
- `redirect(url, status?)` responde `307` por padrão. Aceita `301`, `302`,
  `303`, `307` e `308`. Na navegação no cliente, o router vai para o destino.
- Dentro de um `loading.tsx`, o status ainda sai certo se o sinal chegar antes
  do primeiro byte.

## Quem pode ver: `policy`

Uma `policy` num layout protege a pasta inteira. Ela é checada **no Rust,
antes de qualquer JS da rota**: o loader e a página nem rodam.

```tsx app/admin/layout.tsx
import type { RoutePolicy } from "@oxact/client";

export const policy: RoutePolicy = { type: "roles", roles: ["admin"] };
```

- Sem sessão: `401` com o `unauthorized.tsx`. Com `redirect: "/entrar"` na
  policy, um `307` para lá.
- Com sessão, mas sem o papel: `403` com o `forbidden.tsx`.
- Os tipos são os das [actions](actions): `public`, `authenticated` e `roles`.
- As policies se somam do layout raiz até a rota. Um `page.server.ts` ou um
  `route.ts` também pode exportar a sua.
- Vale na carga, na navegação no cliente e nos route handlers da pasta.

## Metadados

Exporte `metadata` em `layout.tsx`, `page.tsx` ou `page.server.ts`, ou
`generateMetadata` para calcular com os dados do loader:

```tsx app/layout.tsx
export const metadata = { title: { default: "Loja", template: "%s · Loja" } };
```

```tsx app/tarefas/page.tsx
export const metadata = { title: "Tarefas", description: "Suas tarefas." };
```

O título da página vira `Tarefas · Loja`. Open Graph, canonical, ícones e o
resto estão em [metadata](metadata).

## Página sem JavaScript

```ts app/sobre/page.server.ts
export const hydrate = false;
```

A página sai só com HTML e CSS, sem nenhum script. Os `Link` viram links
comuns, com navegação normal do navegador. Serve para páginas de conteúdo e de
marketing. Em `npm run dev` a página continua com JS, para o HMR funcionar;
o efeito aparece no build.
