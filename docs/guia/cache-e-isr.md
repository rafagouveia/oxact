# Cache e ISR

## ISR (páginas em cache)

```ts
// page.server.ts
import type { PageCache } from "@oxact/client";
export const cache: PageCache = { revalidate: 30, tags: ["tarefas"], query: ["pagina"] };
```

- **A query string não faz parte da chave**, a não ser os parâmetros listados em
  `query`. `/tarefas?utm_source=x` e `/tarefas?fbclid=y` são a mesma página;
  `/tarefas?pagina=2` é outra. Os parâmetros fora da lista nem chegam ao loader
  nem à página: ela é renderizada com a URL canônica (sem eles). Sem `query`, a
  query inteira é ignorada. Antes, cada query nova virava uma entrada, e uma
  enxurrada de `?x=1`, `?x=2`… expulsava as páginas legítimas do cache.
- O `Cache-Control` sai com `s-maxage=<revalidate>` e
  `stale-while-revalidate=<segundos>`, a mesma janela em que o Rust serve a
  versão velha (até 10× o `revalidate`, no mínimo 60 s): uma CDN na frente faz o
  mesmo que o servidor.
- Cada página em cache tem um ETag forte; `If-None-Match` igual responde `304`.
- O HTML é guardado inteiro (e já comprimido). Requisições seguintes saem do
  Rust sem tocar no V8: ~227 mil req/s no exemplo.
- Depois de `revalidate` segundos, a versão velha é servida enquanto uma única
  regeneração roda em segundo plano.
- Misses simultâneos da mesma URL esperam uma renderização só.
- Com sessão, a página inteira fica fora do ISR. O [shell PPR](ppr.md)
  compartilhado é um caso separado.
- A captura e a regeneração do ISR limitam o corpo a 5 MiB. Acima disso a
  captura é descartada e a regeneração pode falhar. O limite não representa
  a memória total do processo nem restringe o tamanho da resposta ao cliente.
- A diretiva interna de ISR não basta para armazenar respostas com
  `Set-Cookie` ou `Cache-Control` contendo `private`, `no-cache` ou `no-store`.
  O bloqueio conservador pode reduzir acertos. Invalide entradas antigas ao
  tornar uma página privada. Essa regra não purga o que já estava armazenado.
- Uma página que lê `headers()`, `cookies()` ou chama `connection()` (no
  loader, em `generateMetadata` ou no render) fica fora do ISR, mesmo com
  `cache` no `page.server.ts`.
- O header `x-oxact-cache` mostra `HIT`, `STALE` ou `MISS`. Em dev não há ISR.
- Páginas pré-renderizadas no build ([SSG](ssg.md)) entram no ISR no boot:
  o primeiro acesso já é `HIT`.

Invalidação, numa action:

```ts
import { revalidatePath, revalidateTag } from "@oxact/server/cache";
revalidateTag("tarefas");
revalidatePath("/tarefas");   // qualquer query
```

## Cache de fragmento (`<Cached>`)

Guarda o HTML de um trecho da página no cache do Rust. A página continua sendo
renderizada a cada requisição, mas o trecho em cache é pulado. Diferente do ISR,
**funciona em páginas de quem está logado**: o resto da página pode depender da
sessão, o fragmento não.

```tsx
import { Cached } from "@oxact/client";

export default function Produto({ data }: PageProps<Data>) {
  return (
    <>
      <Carrinho />                       {/* do usuário: renderizado sempre */}
      <Cached id={`produto:${data.id}`} ttl={300} tags={["produtos"]}>
        <FichaTecnica produto={data} />  {/* igual para todos: vem do cache */}
      </Cached>
    </>
  );
}
```

- `id` identifica o conteúdo: inclua tudo o que o diferencia (id, idioma...).
- `revalidateTag("produtos")` numa action invalida o fragmento na hora.
- No navegador o trecho hidrata normalmente e continua interativo.
- O trecho é renderizado à parte, de forma síncrona e **sem a sessão**: dentro
  dele não use `useSession`, `useId` nem dados assíncronos (`use`, Suspense).
- Em `oxact dev` nada é guardado, para o HMR mostrar o código novo.

## Cache de dados

```ts
import { cache } from "@oxact/server/cache";

const cotacao = await cache.wrap("cotacao:usd", () => buscar(), { ttl: 60, tags: ["cotacao"] });
cache.set("chave", valor, { ttl: 300 });
cache.get<Tipo>("chave");
```

Compartilhado por todos os isolates do processo (Rust, moka), com limite de
memória. `cache.get` é síncrono e lê só a memória; `cache.lookup` e
`cache.wrap` consultam também o store compartilhado, se houver. Entre réplicas
(Redis) e entre restarts (disco), ver [cache distribuído](cache-distribuido.md).

## Veja também

- [PPR](ppr.md): o shell da página no cache, mesmo para quem tem sessão; só os
  buracos rodam a cada requisição. A mesma página explica o aquecimento do
  cache pelo tráfego (`server.warm`).
- [`"use cache"`](use-cache.md): açúcar sobre `cache.wrap`, com `cacheLife` e
  `cacheTag`.
