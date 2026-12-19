---
titulo: Cache
descricao: Páginas inteiras em cache (ISR), trechos em cache com <Cached>, cache de dados e invalidação por tag ou caminho.
---

Nesta página você vai guardar páginas inteiras, trechos de página e resultados de consultas no cache do Rust, e invalidar tudo isso quando os dados mudam. Os três usam o mesmo cache em memória, compartilhado por todos os isolates do processo.

| Mecanismo | O que guarda | Vale para quem está logado? |
|---|---|---|
| ISR (`cache` em `page.server.ts`) | O HTML da página inteira | Não |
| `<Cached>` | O HTML de um trecho | Sim |
| `cache.wrap` / `get` / `set` | Qualquer valor JSON | Sim |

Em `npm run dev` não há ISR e `<Cached>` não guarda nada, para o HMR mostrar o código novo. Teste o cache num build de produção.

## ISR

Com sessão, a página inteira fica fora do ISR. O shell compartilhado de [PPR](ppr) é um caso separado. Mantenha conteúdo privado fora de trechos compartilhados. A captura e a regeneração do ISR limitam o corpo armazenado a 5 MiB. Esse teto não limita a resposta nem a memória total do processo.

O cache rejeita novas respostas com `Set-Cookie` ou `Cache-Control` contendo `private`, `no-cache` ou `no-store`. Invalide entradas antigas ao tornar uma página privada.

Exporte `cache` no `page.server.ts` da rota:

```ts app/tarefas/page.server.ts
import type { PageCache } from "@oxact/client";

export const cache: PageCache = { revalidate: 30, tags: ["tarefas"], query: ["pagina"] };

export async function loader() {
  // …
}
```

- `revalidate`: segundos até a página ficar velha.
- `tags`: nomes para invalidar com `revalidateTag()`.
- `query`: parâmetros da query string que fazem parte da chave. Padrão: nenhum.

A primeira requisição renderiza e guarda o HTML, já comprimido em brotli e gzip. As seguintes saem do Rust sem tocar no V8: nem o loader nem o React rodam.

<div data-widget="isr"></div>

O header `x-oxact-cache` mostra o que aconteceu:

| Valor | Significado |
|---|---|
| `HIT` | Veio do cache, dentro do prazo. |
| `STALE` | Veio do cache, mas o prazo passou. Uma regeneração começou em segundo plano. |
| `MISS` | Foi renderizada agora. Aparece em toda página renderizada em produção, com ou sem ISR. |

```bash
$ curl -sI http://127.0.0.1:3000/tarefas | grep -i "x-oxact-cache"
x-oxact-cache: HIT
```

### Como o prazo funciona

- **Stale-while-revalidate:** depois de `revalidate` segundos, a versão velha continua sendo servida enquanto **uma** regeneração roda em segundo plano. Ninguém espera pelo render.
- Se a regeneração falhar, a versão velha continua e o erro vai para o log.
- A versão velha fica guardada por até 10 vezes o `revalidate` (no mínimo 60 s). Depois disso, a próxima requisição é um `MISS`.
- **Coalescência:** vários `MISS` simultâneos da mesma URL esperam uma renderização só, em vez de renderizar cada um.

### O que entra no cache

- A chave é o caminho mais os parâmetros listados em `query`. Com `query: ["pagina"]`, `/produtos?pagina=2` e `/produtos?pagina=3` são páginas diferentes, e `/produtos?utm_source=x` é a mesma página que `/produtos`.
- Os parâmetros fora da lista não chegam ao loader nem à página: ela é renderizada com a URL canônica, sem eles. Assim, uma enxurrada de `?x=1`, `?x=2`… não enche o cache nem expulsa as páginas legítimas.
- Só respostas 200. Um 404, um redirecionamento ou um erro nunca são guardados.
- Páginas acima de 5 MiB não são guardadas.
- A resposta também leva `cache-control: public, max-age=0, s-maxage=<revalidate>, stale-while-revalidate=<segundos>`, para um CDN na frente poder guardar. A janela é a mesma do servidor: até 10 vezes o `revalidate` (no mínimo 60 s) menos o `revalidate`.
- Cada página guardada tem um ETag forte. Um `If-None-Match` igual responde `304` sem corpo.

:::nota Quem lê a requisição sai do ISR
Uma página que chama `headers()`, `cookies()` ou `connection()` (no loader, em
`generateMetadata` ou no render) depende da requisição: ela sai com
`cache-control: private, no-store` e nunca é guardada, mesmo com `cache` no
`page.server.ts`.
:::

:::nota Sessão nunca usa o ISR
Quem tem o cookie de sessão nunca recebe uma página do cache e nunca gera uma. O HTML sai com `cache-control: private, no-cache`. O loader recebe `session: null` quando a página é gerada para o cache.
:::

## Cache de fragmento: `<Cached>`

`<Cached>` guarda o HTML de um trecho da página. A página continua sendo renderizada a cada requisição, mas o trecho em cache é pulado. Diferente do ISR, funciona em páginas de quem está logado: o resto da página pode depender da sessão, o trecho não.

```tsx app/produtos/[id]/page.tsx
import { Cached, type PageProps } from "@oxact/client";
import { Carrinho } from "../../_components/carrinho";
import { FichaTecnica } from "./ficha-tecnica";
import type { Data } from "./page.server";

export default function Produto({ data }: PageProps<Data>) {
  return (
    <main>
      <Carrinho /> {/* depende do usuário: renderizado sempre */}
      <Cached id={`produto:${data.produto.id}`} ttl={300} tags={["produtos"]}>
        <FichaTecnica produto={data.produto} /> {/* igual para todos: vem do cache */}
      </Cached>
    </main>
  );
}
```

| Prop | Padrão | O que faz |
|---|---|---|
| `id` | obrigatório | Identifica o conteúdo. Inclua tudo que o diferencia: id, idioma, página. |
| `ttl` | 60 | Segundos no cache. |
| `tags` | `[]` | Invalidação com `revalidateTag()`. |

<div data-widget="fragmento"></div>

No navegador, o trecho hidrata normalmente e continua interativo. No [benchmark](benchmarks), a página pesada com a tabela em `<Cached>` foi 7–9× mais rápida que a mesma página sem cache.

### Restrições

O trecho é renderizado à parte, de forma síncrona e sem a sessão. Dentro de `<Cached>`:

- **Sem sessão:** `useSession()` devolve `null` no servidor, e o HTML guardado é o mesmo para todos. Conteúdo do usuário fica fora do trecho.
- **Sem `useId`:** o id gerado à parte não bate com o da hidratação.
- **Sem dados assíncronos:** nada de `use(promise)` nem Suspense esperando dados. Carregue tudo no loader e passe por props.
- **O `id` é a chave:** se o conteúdo muda com algo que não está no `id` nem nas `tags`, o cache mostra a versão errada até o `ttl` vencer.

## Cache de dados

Para guardar o resultado de uma consulta ou de uma API externa, use `cache` de `@oxact/server/cache` no loader ou na action:

```ts app/page.server.ts
import { cache } from "@oxact/server/cache";
import { db } from "@oxact/server/db";

export async function loader() {
  const ranking = await cache.wrap(
    "ranking:semana",
    () => db.query("select produto, sum(qtd) as total from vendas group by produto order by total desc limit 10"),
    { ttl: 120, tags: ["vendas"] },
  );
  return { ranking };
}
```

| Função | O que faz |
|---|---|
| `cache.wrap(chave, fn, { ttl, tags })` | Devolve do cache ou chama `fn`, guarda e devolve. Chamadas simultâneas no mesmo isolate esperam a mesma `fn`. |
| `cache.get<T>(chave)` | O valor ou `undefined` (só a memória deste processo). |
| `cache.lookup<T>(chave)` | Como `get`, consultando também o store compartilhado (Redis, disco). Devolve uma promise. |
| `cache.set(chave, valor, { ttl, tags })` | Guarda. `ttl` padrão: 60 s. |
| `cache.delete(chave)` | Remove. |

Os valores passam por JSON (um `Date` volta como string). O cache é limitado por memória (256 MiB, somando páginas, fragmentos e dados) e descarta entradas quando enche. `cache.get` lê só a memória deste processo; `cache.wrap` e `cache.lookup` também consultam o [store compartilhado](#entre-replicas-e-restarts), se houver.

## Invalidação

Numa action, depois de gravar:

```ts app/tarefas/actions.ts
import { revalidatePath, revalidateTag } from "@oxact/server/cache";

revalidateTag("tarefas");            // páginas ISR, <Cached> e dados com essa tag
revalidatePath("/tarefas");          // páginas ISR desse caminho, com qualquer query
revalidateTag("tarefas", "resumo");  // aceita várias
```

A invalidação apaga as entradas na hora: a próxima requisição é um `MISS`, não um `STALE`. Use tags quando o mesmo dado aparece em várias páginas; use `revalidatePath` quando só aquela URL muda.

## `"use cache"` {#use-cache}

Para quem vem do Next, a diretiva `"use cache"` é outra forma de escrever o cache de dados e o `<Cached>`.

Açúcar sobre [`cache.wrap`](cache#cache-de-dados) e o cache de
fragmento, para quem vem do Next. Não é uma matriz de cache nova: o resultado
vai para o mesmo cache do Rust, com HIT, STALE e MISS.

```ts
import { cacheLife, cacheTag } from "@oxact/server/cache";

export async function produtos(categoria: string) {
  "use cache";
  cacheLife("minutes");
  cacheTag("produtos");
  return db.query("select * from produtos where categoria = ?", [categoria]);
}
```

```tsx
// Componente: o HTML fica no cache de fragmento (como o <Cached>).
function Avaliacoes({ id }: { id: number }) {
  "use cache";
  cacheLife("hours");
  return <Estrelas id={id} />;
}
```

### Regras

- **Função `async`** (o resultado precisa ser JSON) ou **componente** (nome
  com maiúscula, sem `async`).
- **Só no nível do módulo.** Numa função interna, as variáveis capturadas não
  entrariam na chave: é erro de build. `"use cache"` no topo do arquivo também.
- **A chave** é o arquivo, o nome, o hash do módulo (um deploy com código novo
  não lê o resultado do velho) e os argumentos (ou as props) serializados com
  as chaves em ordem. Função, `Map`, instância de classe ou objeto circular
  como argumento é erro; argumentos acima de 4 KB também.
- **Sem requisição lá dentro.** `headers()`, `cookies()`, `connection()` e
  `useSession()` são erro de build (se importados do Oxact) e, de novo, em
  execução. O resultado é compartilhado entre usuários: passe o que precisar
  como argumento.
- No navegador (um componente que hidrata), é uma função comum.
- Com PPR, o resultado entra no shell.
- Com i18n, o locale entra na chave; em draft mode, calcula na hora, sem cache.

### `cacheLife` e `cacheTag`

| Perfil | `revalidate` | `expire` |
|---|---:|---:|
| `"seconds"` | 1 s | 1 min |
| `"minutes"` | 1 min | 1 h |
| `"hours"` | 1 h | 1 dia |
| `"days"` | 1 dia | 1 semana |
| `"weeks"` | 1 semana | 30 dias |
| `"max"` | 30 dias | 1 ano |
| padrão | 15 min | 1 dia |

Depois de `revalidate`, a função devolve o valor velho e recalcula atrás (uma
vez por chave); depois de `expire`, o valor some. `cacheLife({ revalidate: 30,
expire: 600 })` também vale. Num componente, `revalidate` é o prazo do HTML.

`cacheTag("produtos")` dá a tag para `revalidateTag("produtos")` invalidar.

### O que não existe (de propósito)

`unstable_cache`, `updateTag`, `refresh`, `revalidateTag(tag, perfil)` e
`"use cache: private"`. O refresh depois de uma action já lê o que ela gravou,
e a regra para dado de usuário continua a mesma: não vai para cache
compartilhado.

No build nativo (`--native`), `"use cache"` é erro de build (o transform é do
plugin do Vite).

## Rascunho (draft mode) {#rascunho}

O draft mode mostra o rascunho do CMS a quem está editando, enquanto o resto
do mundo continua recebendo a página do cache. É o `draftMode()` do Next, em
`@oxact/server/headers`.

### Ligar e desligar

Um route handler protegido por segredo liga o preview e manda para a página:

```ts app/api/preview/route.ts
import { draftMode } from "@oxact/server/headers";
import { PREVIEW_SECRET } from "../../_segredos";

export async function GET(request: Request) {
  const url = new URL(request.url);
  if (url.searchParams.get("secret") !== PREVIEW_SECRET) {
    return new Response("segredo inválido", { status: 401 });
  }
  (await draftMode()).enable();
  const slug = url.searchParams.get("slug") ?? "";
  // Só caminhos do app: nada de redirect aberto.
  const destino = slug.startsWith("/") && !slug.startsWith("//") ? slug : "/";
  return new Response(null, { status: 307, headers: { location: destino } });
}
```

```ts app/api/preview/sair/route.ts
import { draftMode } from "@oxact/server/headers";

export async function GET() {
  (await draftMode()).disable();
  return new Response(null, { status: 307, headers: { location: "/" } });
}
```

O CMS aponta o botão "pré-visualizar" para
`/api/preview?secret=...&slug=/blog/meu-post`.

:::nota De onde vem o segredo
O servidor não tem `process.env` em tempo de execução. Um módulo importado só
por código do servidor (route handlers, `page.server.ts`) nunca vai para o
navegador: `app/_segredos.ts` pode exportar o valor, vindo do `define` do
`vite.config.ts` no build (`PREVIEW_SECRET: JSON.stringify(process.env.PREVIEW_SECRET)`).
:::

### Na página

```ts app/blog/[slug]/page.server.ts
import { draftMode } from "@oxact/server/headers";

export const cache = { revalidate: 3600, tags: ["posts"] };

export async function loader({ params }: { params: { slug: string } }) {
  const { isEnabled } = await draftMode();
  return buscarPost(params.slug, { rascunho: isEnabled });
}
```

`draftMode().isEnabled` funciona no loader, em `generateMetadata`, em Server
Components, nos route handlers e no proxy. Ler não deixa a página dinâmica.

### O que o Rust garante

- O cookie `rr_draft` é **assinado pelo Rust** (HMAC-SHA256, com uma chave
  derivada do `OXACT_SECRET`, diferente da das sessões), `HttpOnly`,
  `SameSite=Lax`, `Secure` como as sessões, e vale por um dia. O JS só pede
  "ligar" ou "desligar"; o valor nunca vem dele, e o token não chega ao JS.
- Com o cookie válido, a requisição **não lê nem grava** o ISR, as páginas do
  SSG nem o `<Cached>`, em nenhuma camada (memória, Redis ou disco), e
  `cache.wrap` calcula na hora. `cache.get`/`lookup` não acham nada,
  `cache.set`/`delete` não gravam, e `revalidateTag`/`revalidatePath` são
  ignorados (com um aviso no log): o preview nunca invalida o publicado nem
  publica invalidação para as outras réplicas. Uma server action continua
  invalidando normalmente. A resposta sai com
  `Cache-Control: private, no-store`: nenhuma CDN guarda.
- O JS fica sabendo do preview por um header que só o Rust põe
  (`x-oxact-draft`); o mesmo header vindo do navegador é descartado, e um
  cookie forjado ou expirado vale como "sem preview".
- O teste `tests/smoke/fase15d.mjs` confere que o primeiro acesso de uma URL em
  preview não deixa nada no cache: o acesso público seguinte é `MISS` e
  mostra a versão publicada.

### Diferenças para o Next

| Next | Oxact |
|---|---|
| `draftMode()` de `next/headers` | `draftMode()` de `@oxact/server/headers` |
| cookie `__prerender_bypass` | `rr_draft`, assinado pelo Rust |
| `SameSite=None` (para o iframe do CMS) | `SameSite=Lax`; preview dentro de iframe de outro domínio não leva o cookie |
| `enable()` em Server Actions | só em route handlers e no proxy |

## Entre réplicas e restarts

Por padrão o cache vive na memória do processo. Com um store atrás dela, ele vale entre réplicas (Redis) ou sobrevive a um restart (disco). A memória continua na frente: um `HIT` nunca sai do processo.

:::abas
```ts oxact.config.ts
export default defineConfig({
  cache: { store: "redis", redis: { url: "redis://cache:6379", prefix: "loja" } },
});
```
```ts oxact.config.ts (disco)
export default defineConfig({
  cache: { store: "disk", disk: { dir: "/var/lib/loja/cache", maxBytes: 2 * 1024 ** 3 } },
});
```
:::

Ou só com variáveis: `REDIS_URL=redis://cache:6379` liga o Redis, `OXACT_CACHE_DIR=/var/lib/loja/cache` liga o disco. Flags e variáveis vencem a config (veja [Configuração](configuracao)).

| | Redis | Disco |
|---|---|---|
| Para quê | Várias réplicas atrás de um balanceador | Uma instância que não pode começar fria |
| Páginas ISR, `cache.set`, tags | Divididos entre as réplicas | Gravados já comprimidos; voltam no boot, com a idade de antes |
| `revalidateTag` / `revalidatePath` | Chegam a todas as réplicas por pub/sub | Apagam os arquivos: a página não volta depois do restart |
| Limite | O do Redis (cada chave com `PX` igual ao TTL) | `disk.maxBytes` (padrão 1 GiB); sai primeiro o que vence antes |

Como funciona:

- **Escrita**: memória na hora; uma fila única leva a cópia ao store, sem o isolate esperar. Gravação em disco é atômica (arquivo temporário e `rename`).
- **Leitura**: `cache.get` e `<Cached>` leem só a memória; `cache.wrap`, `cache.lookup` e o ISR, se faltar na memória, buscam no store e repõem a memória.
- **Invalidação**: local na hora, depois o store, depois uma mensagem para as outras réplicas.

Páginas e fragmentos `<Cached>` guardados no store valem só para o build que os gerou: depois de um deploy, o HTML antigo (com assets que não existem mais) é descartado. As páginas do SSG entram no boot só onde o disco não trouxe uma versão mais nova, e ficam fora do Redis.

:::nota Consistência eventual
Quem chamou `revalidateTag` vê o efeito na hora. As outras réplicas, quando a mensagem chega: com Redis local, cerca de 1,4 ms; na rede, some a latência até o Redis. Não há ordem global entre réplicas: a última escrita que chegou ao Redis vence. Se o Redis cair, a memória continua servindo e as invalidações perdidas vencem pelo TTL.
:::
