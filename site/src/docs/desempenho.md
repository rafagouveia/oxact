---
titulo: Desempenho
descricao: Como escolher o cache certo, o que conferir antes de ir para produção e como medir.
---

Nesta página você vai escolher a estratégia de cache de cada página, revisar o app com uma lista curta e medir o resultado. O framework já é rápido sem ajuste; os itens abaixo evitam desperdiçar isso.

## Qual cache usar

<div data-widget="qual-cache"></div>

Em resumo:

- **A página é igual para todos os visitantes sem login?** Use ISR. Ela passa a sair do Rust sem tocar no V8.
- **A página depende do usuário, mas tem um trecho pesado igual para todos?** Ponha o trecho em `<Cached>`.
- **O caro é uma consulta ou uma API, usada em várias páginas?** Use `cache.wrap` no loader.
- **Muda a cada requisição e é barata?** Não use cache.

Detalhes de cada um em [Cache](cache).

## Checklist

### Páginas de conteúdo sem JS

Páginas que não têm interação (marketing, preços, termos) não precisam hidratar. O build detecta essas páginas sozinho e as manda só com HTML e CSS: nenhum JS é baixado e os links viram navegação normal do navegador (veja [Só o necessário](so-o-necessario)). Para forçar num sentido ou no outro, exporte `hydrate`:

```ts app/(marketing)/precos/page.server.ts
export const hydrate = false;
```

Em `npm run dev` a opção é ignorada, para o HMR continuar funcionando.

### ISR onde der

Listas públicas, páginas de produto, painéis vistos por visitantes: qualquer página que tolera alguns segundos de atraso. Combine um `revalidate` generoso com `revalidateTag` nas actions, e a página fica sempre atual sem renderizar a cada requisição.

```ts app/page.server.ts
export const cache: PageCache = { revalidate: 300, tags: ["estoque"] };
```

### `<Cached>` em páginas de quem está logado

O ISR não vale para quem tem sessão. Nessas páginas, procure o trecho mais pesado que não depende do usuário (uma tabela, um catálogo, um texto longo renderizado de Markdown) e envolva em `<Cached>` com um `id` que identifique o conteúdo.

### Loaders enxutos

- Rode consultas independentes em paralelo com `Promise.all`.
- Selecione só as colunas que a página mostra e use `limit`. Tudo que o loader devolve vai no HTML e em cada navegação.
- Crie índice para as colunas de `where` e `order by`.

```ts app/page.server.ts
export async function loader() {
  const [resumo, recentes] = await Promise.all([
    db.query("select count(*) as produtos, coalesce(sum(quantidade), 0) as unidades from produtos"),
    db.query("select id, nome, quantidade from produtos order by atualizado_em desc limit 8"),
  ]);
  return { resumo: resumo[0], recentes };
}
```

```ts app/_db/index.ts
// Rodados por prepararBanco() na primeira requisição (veja Dados e banco).
const TABELAS = [
  "create table if not exists produtos (id integer primary key, nome text not null, quantidade integer not null, atualizado_em text not null)",
  "create index if not exists produtos_atualizado on produtos (atualizado_em)",
];
```

### Pouco trabalho no render

O render roda a cada requisição sem cache e ocupa a thread que também atende o HTTP.

- Crie formatadores `Intl` uma vez, no nível do módulo, e não dentro do componente. Eles funcionam no snapshot.
- Ordene, agrupe e filtre no banco, não em JS a cada render.
- Evite listas gigantes: pagine. No benchmark, a página com uma tabela de 300 linhas atende cerca de 35× menos requisições que uma página quase vazia (veja [Benchmarks](benchmarks)).

```ts app/_lib/formato.ts
const moeda = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
export const reais = (centavos: number) => moeda.format(centavos / 100);
```

### Quantidade de isolates

Por padrão, o servidor cria um isolate por núcleo disponível. `OXACT_WORKERS` (ou `--workers`) muda isso:

```bash
$ env OXACT_WORKERS=4 ./meu-app
```

Reduza quando outros processos dividem a máquina (o banco, por exemplo) ou quando a memória é curta: cada isolate tem heap próprio, de até 512 MiB.

## Medindo

### Confira o cache

Em produção, todas as páginas trazem `x-oxact-cache`:

```bash
$ curl -sI http://127.0.0.1:3000/ | grep -i "x-oxact-cache"
x-oxact-cache: MISS
$ curl -sI http://127.0.0.1:3000/ | grep -i "x-oxact-cache"
x-oxact-cache: HIT
```

Uma página com ISR que segue em `MISS` costuma ter um destes motivos: a requisição leva o cookie `rr_session`, a resposta não é 200, ou o servidor está em `npm run dev`.

### Teste de carga

Meça sempre o build de produção, nunca o `npm run dev`. Com [oha](https://github.com/hatoo/oha) ou [wrk](https://github.com/wg/wrk):

```bash
$ oha -z 10s -c 64 http://127.0.0.1:3000/tarefas
$ wrk -t4 -c64 -d10s http://127.0.0.1:3000/tarefas
```

Para o número fazer sentido:

- **Aqueça antes.** A primeira requisição de uma página com ISR renderiza; descarte alguns segundos iniciais.
- **Separe as CPUs.** O gerador de carga na mesma máquina disputa núcleo com o servidor. No Linux, prenda cada um com `taskset` (por exemplo, `taskset -c 0-3 ./meu-app` e `taskset -c 4-7 oha …`).
- **Sem cookie por padrão.** Para medir páginas de quem está logado, passe o cookie (`oha -H "cookie: rr_session=…"`) e lembre que o ISR não vale ali.
- **Compressão conta.** O servidor só comprime se a requisição pedir: mande `-H "accept-encoding: br"` para medir como um navegador. Estáticos e páginas em ISR saem pré-comprimidos (custo zero por requisição). Páginas renderizadas são comprimidas na hora: na página pesada do benchmark, o brotli q4 soma ~0,3 ms de CPU e corta o HTML de 78 KB para 3,6 KB; o zstd soma ~0,07 ms e deixa 4,8 KB. No loopback isso aparece como ~20% menos req/s; numa rede real, o ganho é a transferência 20× menor. Com uma CDN que já comprime, use `--compression off`. Detalhes no `docs/BENCHMARKS.md#compressão-do-html-dinâmico`.
- **Repita.** Outros programas na máquina mexem no resultado em até ±10%; use a mediana de algumas rodadas.

### Core Web Vitals no navegador

`useReportWebVitals` mede LCP, INP, CLS, FCP e TTFB de quem usa o site, sem dependências:

```tsx app/_components/vitals.tsx
import { useReportWebVitals } from "@oxact/client";

export function Vitals() {
  // Cada métrica vai com navigator.sendBeacon (JSON, text/plain) para o seu endpoint.
  useReportWebVitals({ endpoint: "/api/vitals" });
  return null;
}
```

Ou receba cada métrica numa função: `useReportWebVitals((metric) => console.log(metric.name, metric.value, metric.rating))`. Cada uma chega uma vez, com o valor final: LCP na primeira interação, CLS e INP quando a página fica oculta. O `rating` (`good`, `needs-improvement`, `poor`) segue os limites do Google. O endpoint pode ser um [route handler](route-handlers) (o exemplo `hello` tem um em `app/api/vitals/route.ts`).

## Server Components

Com [`rsc: true`](rsc), gerar a página custa mais CPU que o SSR: 6–8× por requisição sem cache, nas páginas do benchmark ([números](benchmarks)).

- Página de conteúdo que muda pouco: ISR (`export const cache`). Em cache, o modo RSC sai do Rust como o SSR.
- O ganho do RSC está no navegador: menos JS (só os `"use client"`) e nenhuma hidratação dos Server Components. Uma página sem Client Component não leva JS nenhum.
- Se o servidor é o gargalo e o app não precisa de bibliotecas `"use client"`, o SSR padrão continua o caminho mais rápido.

## Custo da observabilidade

Com a telemetria desligada, o custo fica no ruído. Ligada, o OpenTelemetry soma alguns microssegundos por requisição, o que pesa numa página leve ou em cache e some numa página que renderiza de verdade. Os números estão em [Benchmarks](benchmarks); a configuração, em [Observabilidade](observabilidade).

## Números

As medições do projeto (contra Next, React Router, Node e Bun), o método e onde o Oxact perde estão em [Benchmarks](benchmarks). Para reproduzir, o repositório tem `benchmarks/run.sh`.
