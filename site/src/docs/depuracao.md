---
titulo: Depurar
descricao: Onde ficam os logs, o que significa cada erro e como medir uma página com curl e com o navegador.
---

Esta página ajuda a achar a causa de um problema: onde ver os logs, o que cada status HTTP quer dizer, por que o build ou a hidratação falham e como conferir se uma página veio do cache.

## Busque pelo sintoma

Digite o sintoma ou o status HTTP que você está vendo.

<div data-widget="sintomas"></div>

## Logs

Tudo sai no terminal do processo: em dev, no terminal do `npm run dev`; em produção, na saída do executável (o `journalctl` no systemd, `docker logs` no contêiner). Não há arquivo de log.

São dois tipos de linha:

- **Logs do servidor** (Rust), com horário, nível e origem:

  ```text
  2026-11-20T11:56:56.655Z  INFO oxact_server::prod: isolates iniciados snapshot=true ms=12
  2026-11-20T11:56:56.658Z  WARN oxact_server: OXACT_SECRET não definido: sessões não sobrevivem a um restart
  2026-11-20T11:56:56.658Z  INFO oxact_server::inline_http: ouvindo em http://127.0.0.1:3000 (HTTP na thread de cada isolate) isolates=2
  ```

- **`console.log` e `console.error` do código de servidor** (loaders, actions, componentes no SSR), impressos como estão. Erros de renderização aparecem aqui com a pilha.

`RUST_LOG` controla os logs do servidor. O padrão é `info`:

```bash
$ RUST_LOG=debug oxact start                  # tudo, inclusive cada isolate que sobe e encerra
$ RUST_LOG=warn ./app                              # só avisos e erros
$ RUST_LOG=info,oxact_runtime=debug ./app      # debug só do runtime JS
```

Para logs sem cores (num arquivo ou num coletor), defina `NO_COLOR=1`.

### Mensagens comuns

| Mensagem no log | O que significa |
|---|---|
| `OXACT_SECRET não definido: sessões não sobrevivem a um restart` | Falta o segredo; as sessões usam uma chave aleatória. Veja [Configuração](configuracao). |
| `falha no SSR` | A renderização falhou antes do HTML sair. A resposta foi `500`. |
| `erro durante o streaming do SSR` | A renderização falhou depois do primeiro byte. A conexão é encerrada e a página fica incompleta. |
| `status/headers definidos depois do primeiro byte: ignorados` | Um status ou header chegou tarde demais; o status `200` já tinha saído. |
| `JS preso sem devolver o controle: isolate interrompido` | JS síncrono rodou mais de 5 s seguidos. |
| `limite de heap atingido: isolate interrompido` | O isolate passou de 512 MiB de memória. |
| `recriando isolate` | Depois de uma interrupção, o isolate sobe de novo a partir do snapshot. |
| `action app/…/actions.ts#nome falhou:` | A action lançou um erro que não é `ActionError`. O cliente recebe `500` com `{ "code": "internal" }`; a pilha vem logo abaixo. |
| `action falhou` / `loader falhou` | A chamada ao isolate falhou antes de chegar ao seu código ou no meio dele (ex.: isolate interrompido). |
| `ISR: regeneração falhou; a versão velha continua` | A página em cache não pôde ser regenerada; a versão anterior segue no ar. |
| `flags do V8 não reconhecidas` | Algum item de `OXACT_V8_FLAGS` não existe. |
| `unhandled promise rejection:` | Uma promise rejeitou sem `catch`. O isolate segue funcionando. |
| `o Vite encerrou` | Só em dev: o processo do Vite caiu. Veja o erro dele logo acima. |

## Erros de SSR

Um erro durante a renderização de uma página nunca mostra detalhes ao usuário:

- **Erro na página, num layout ou no `loader`:** status `500` com uma página genérica ("Algo deu errado."). A pilha vai para o log.
- **Erro dentro de um `Suspense` (`loading.tsx`):** o HTML já saiu com `200`. O React manda o fallback e tenta renderizar o trecho no navegador; lá, o `error.tsx` da pasta mostra o erro.
- **Falha no runtime antes do HTML** (isolate interrompido, tempo esgotado): status `500` com o texto `Internal Server Error`, e a causa no log como `falha no SSR`.

O `error.tsx` só atua no navegador. No servidor, o erro vira o `500` acima.

Em produção o bundle é minificado, então a pilha aponta para posições do bundle (`oxact:server:150:24474`). Para ver nomes de função e arquivos, reproduza o erro em `npm run dev`.

## Dev e produção

Algumas coisas só acontecem em um dos modos:

| | `npm run dev` | Produção |
|---|---|---|
| Isolates | 1 | um por núcleo (`OXACT_WORKERS`) |
| ISR e `<Cached>` | desligados: toda página é renderizada | ligados |
| Header `x-oxact-cache` | não aparece | `HIT`, `STALE` ou `MISS` |
| Cookie de sessão | sem `Secure` | com `Secure` (exceto com `--insecure-cookies`) |
| Arquivos do cliente | servidos pelo Vite | em memória, com brotli e gzip |
| Bundle de servidor | módulos separados, vindos do Vite | um arquivo minificado, carregado do snapshot |
| Snapshot do V8 | não existe | gerado no build |

Se algo funciona em dev e falha em produção, as suspeitas mais comuns são: código de nível de módulo que acessa banco ou rede (quebra o snapshot), uma página que passou a vir do cache (ISR), e cookies `Secure` em HTTP sem TLS.

## Erros de build e do snapshot

O `npm run build` roda o Vite e depois avalia o bundle de servidor num V8 para gerar o snapshot. Nesse momento não há banco, cache nem rede. Código de nível de módulo que tenta usá-los quebra o build:

```text
não foi possível gerar o snapshot do V8 (exit status: …)
```

O erro do JS aparece logo acima dessa linha. Corrija levando o acesso para dentro do `loader`, da action ou de uma função chamada por eles:

:::abas
```ts Quebra o build
import { db } from "@oxact/server/db";

// roda ao avaliar o módulo, durante o build
const categorias = await db.query("select * from categorias");

export function loader() {
  return { categorias };
}
```
```ts Funciona
import { db } from "@oxact/server/db";

export async function loader() {
  return { categorias: await db.query("select * from categorias") };
}
```
:::

Formatadores `Intl` no nível do módulo funcionam: no build eles são criados sob demanda.

Outros erros de build:

| Mensagem | Causa |
|---|---|
| `Vite não encontrado em …/node_modules/vite/bin/vite.js; rode o install da aplicação` | Faltou instalar as dependências. |
| `nenhum runtime JavaScript encontrado: instale o Node 24+ ou o Bun` | Não há `node` nem `bun` no `PATH`. Ou aponte `OXACT_JS_RUNTIME`. |
| `vite build falhou` / `vite build --ssr falhou` | Erro do Vite; a mensagem dele aparece acima. |
| `o export "x" de um módulo "use server" precisa ser criado com action()` | Um arquivo `"use server"` exporta algo que não é `action(...)`. |
| `o input da action precisa ser um schema Zod 4 (ou compatível com JSON Schema)` | O `input` não tem `toJSONSchema()`. |
| `o manifest do cliente deve ter exatamente um entry` | O `vite.config.ts` mudou a entrada do cliente. Volte a usar só `react()` e `oxact()`. |

## Erros de hidratação

Depois do SSR, o React no navegador refaz a árvore sobre o HTML recebido. Se o resultado difere, o React avisa no console do navegador e renderiza o trecho de novo no cliente.

Causas comuns:

- valores que mudam entre servidor e navegador: `Date.now()`, `Math.random()`, fuso horário e idioma em `toLocaleString()`;
- ramos com `typeof window !== "undefined"` que mudam o HTML;
- HTML inválido, como `<div>` dentro de `<p>` ou `<a>` dentro de `<a>`;
- dentro de `<Cached>`: conteúdo que depende da sessão ou usa `useId`. O trecho vem do cache igual para todos.

Para valores que só existem no navegador, renderize um valor neutro no servidor e troque num `useEffect`. Páginas com `export const hydrate = false` no `page.server.ts` não hidratam e não têm esse problema.

## Isolate interrompido

Quando o JS passa de 5 s sem devolver o controle ou de 512 MiB de memória, o isolate é interrompido. As requisições em andamento nele falham com:

```text
o isolate foi interrompido (tempo de CPU ou memória)
```

A página responde `500` e uma action responde `500` com `{ "code": "internal" }`. O isolate é recriado a partir do snapshot logo em seguida.

O que procurar:

- laço síncrono longo ou infinito (processar milhares de linhas, ordenar listas grandes no loader);
- dados demais carregados de uma vez (uma consulta sem `limit`);
- cache em variável de módulo que cresce sem parar.

Mova o trabalho pesado para o banco (filtre, pagine, agregue no SQL) e use [`cache.wrap`](cache) para não recalcular.

Uma renderização que passa de 30 s no total é cancelada com `tempo da renderização esgotado`, mesmo sem travar o isolate (por exemplo, esperando uma API lenta).

## `fetch` bloqueado

Sem o host em `OXACT_ALLOW_NET`, o `fetch` do servidor rejeita com um erro de permissão:

```text
Requires net access to "api.exemplo.com:443", run again with the --allow-net flag
```

A mensagem vem do componente de permissões do Deno; a flag certa aqui é a do Oxact:

```bash
$ env OXACT_ALLOW_NET=api.exemplo.com oxact dev
```

A allowlist vale também em dev.

## Flags do V8

`OXACT_V8_FLAGS` passa flags diretamente ao V8, separadas por espaço. Serve para investigar memória e coleta de lixo:

```bash
$ env OXACT_V8_FLAGS="--trace-gc" ./app
```

Flags desconhecidas geram o aviso `flags do V8 não reconhecidas` e são ignoradas. Não use em produção no dia a dia: algumas deixam o servidor bem mais lento.

## Medir com `curl`

`curl -I` mostra só os headers. Mande `accept-encoding` para ver a compressão:

```bash
$ curl -sI -H 'accept-encoding: br' http://127.0.0.1:3000/tarefas
HTTP/1.1 200 OK
content-type: text/html; charset=utf-8
vary: cookie
vary: accept-encoding
cache-control: public, max-age=0, s-maxage=30, stale-while-revalidate
x-oxact-cache: HIT
content-encoding: br
content-length: 791
```

Headers úteis:

| Header | O que diz |
|---|---|
| `x-oxact-cache` | `HIT`: veio do cache de páginas. `STALE`: veio do cache vencido e uma regeneração começou. `MISS`: foi renderizada agora. Só em produção. |
| `cache-control` | `public, … s-maxage=N` em página ISR; `private, no-cache` em página de quem tem sessão; `no-store` em erro e em actions. |
| `content-encoding` | `br` ou `gzip` em arquivos e em páginas do cache. O HTML renderizado na hora sai sem compressão. |
| `vary: cookie` | Toda página: o HTML pode mudar com a sessão. |

Uma página com sessão nunca vem do cache. Para testar o ISR, use `curl` sem cookie ou uma janela anônima.

Para medir o tempo:

```bash
$ curl -so /dev/null -w 'TTFB %{time_starttransfer}s  total %{time_total}s\n' http://127.0.0.1:3000/
```

## Painel Rede do navegador

No painel Rede (Network) das ferramentas do navegador:

- a requisição do documento mostra os mesmos headers de cima (`x-oxact-cache`, `cache-control`);
- na navegação entre páginas com `<Link>`, os dados chegam por `GET /_oxact/data?url=…`. Uma resposta `4xx` ou `5xx` ali explica uma navegação que virou recarga completa;
- cada action é um `POST /_oxact/action/<id>`. O corpo da resposta traz `error.code` e, em `422`, a lista `issues`;
- em **Timing**, "Waiting for server response" é o tempo até o primeiro byte. Com Suspense, o download continua enquanto o resto do HTML chega.

## React DevTools

A extensão React DevTools funciona com o Oxact como em qualquer app React: inspeciona componentes, props, estado e o Profiler. Use em `npm run dev`. No build de produção o React está minificado e os nomes dos componentes aparecem encurtados.
