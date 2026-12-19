---
titulo: Configuração
descricao: O oxact.config.ts (redirects, rewrites, headers, proxies confiáveis), as variáveis de ambiente e flags do servidor, com padrões, e os limites de cada isolate.
---

Esta página lista tudo o que dá para configurar no servidor: porta, isolates, segredo das sessões, banco, rede e logs. Toda opção do `npm start` (e do executável do app) aceita a flag ou a variável de ambiente; a flag vence.

## Monte o seu `.env`

Filtre as variáveis e marque as que quer usar para montar um `.env`.

<div data-widget="config"></div>

O Oxact não lê arquivos `.env` sozinho. Carregue o arquivo pelo ambiente: `EnvironmentFile=` no systemd, `env_file` no Docker Compose, ou `set -a; . ./.env; set +a` no shell.

## Variáveis e flags

| Variável | Flag | Padrão | Para quê |
|---|---|---|---|
| `PORT` | `--port` | `3000` | Porta HTTP. |
| `HOST` | `--host` | `127.0.0.1` | Interface de rede. Use `0.0.0.0` (ou `::`) em contêiner. |
| `OXACT_WORKERS` | `--workers` | núcleos disponíveis | Quantidade de isolates V8. Cada um atende requisições em paralelo. |
| `OXACT_SECRET` | `--secret` | chave aleatória | Segredo das sessões, com 32 caracteres ou mais. Sem ele, as sessões não sobrevivem a um restart e não valem entre réplicas. |
| `DATABASE_URL` | `--database-url` | nenhum | Banco: `sqlite:arquivo.db`, `postgres://…` ou `mysql://…`. |
| `OXACT_ALLOW_NET` | `--allow-net` | nenhum host | Hosts que o `fetch` do servidor pode acessar, separados por vírgula. `*` libera todos. |
| — | `--insecure-cookies` | desligado | Cookie de sessão sem `Secure`, para HTTP sem TLS (rede local). |
| `OXACT_HTTP` | `--http` | `auto` | Onde o HTTP roda: `auto`, `isolates` ou `shared`. Veja abaixo. |
| `OXACT_TRUSTED_PROXIES` | `--trusted-proxies` | nenhum | Proxies (IP ou CIDR, separados por vírgula) cujo `X-Forwarded-For` vale para o IP do cliente. Veja [Segurança](seguranca#ip-do-cliente-atras-de-um-proxy). |
| `OXACT_RATE_LIMIT` | `--rate-limit` | desligado | Rate limit por IP em todas as rotas menos os estáticos, como `300/60`. |
| `OXACT_COMPRESSION` | `--compression` | `on` | `off` desliga a compressão do HTML renderizado. Veja [Deploy](deploy#compressao). |
| `OXACT_COMPRESSION_MIN_BYTES` | `--compression-min-bytes` | `1024` | Respostas completas menores que isso saem sem compressão. |
| `OXACT_CSP` | `--csp` | `strict` | Content-Security-Policy com nonce: `strict`, `report-only` ou `off`. |
| `OXACT_CSP_POLICY` | `--csp-policy` | política padrão | Política própria; `{nonce}` vira o nonce da resposta. |
| `OXACT_FRAME_OPTIONS` | `--frame-options` | `sameorigin` | Quem pode pôr as páginas num iframe: `sameorigin`, `deny` ou `off`. |
| `OXACT_HSTS` | `--hsts` | desligado | Envia `Strict-Transport-Security` com este `max-age` em segundos. |
| `OXACT_ACCESS_LOG` | `--access-log` | `off` | `json`: uma linha por requisição na saída padrão. Veja [Observabilidade](observabilidade#log-de-acesso). |
| `OXACT_CACHE_STORE` | `--cache-store` | `memory` | Cache compartilhado: `memory`, `redis` ou `disk`. Veja [Cache](cache#entre-replicas-e-restarts). |
| `REDIS_URL` | `--redis-url` | nenhum | Redis do cache (`redis://`, `rediss://`). Sozinha, já liga o `redis`. |
| `OXACT_CACHE_DIR` | `--cache-dir` | nenhuma | Pasta do cache em disco (ISR persistente). Sozinha, já liga o `disk`. |
| `OXACT_CACHE_MAX_MEMORY` | `--cache-max-memory` | 256 MiB | Limite do cache em memória, em bytes. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | nenhum | Liga o OpenTelemetry. Veja [Observabilidade](observabilidade). |
| `OXACT_JS_RUNTIME` | — | `node`, senão `bun` | Caminho do executável que roda o Vite no `dev` e no `build`. |
| `OXACT_V8_FLAGS` | — | nenhuma | Flags extras do V8, separadas por espaço (ex.: `--trace-gc`). Para diagnóstico. |
| `RUST_LOG` | — | `info` | Nível e filtro dos logs (ex.: `warn`, `oxact_server=debug`). |
| `TOKIO_WORKER_THREADS` | — | metade dos isolates, mínimo 2 | Threads do runtime de I/O (banco e, no modo `shared`, HTTP). |

Exemplo com flags:

```bash
$ oxact start --port 8080 --workers 4 --allow-net api.stripe.com,api.resend.com
```

O mesmo com variáveis:

```bash
$ env PORT=8080 OXACT_WORKERS=4 OXACT_ALLOW_NET=api.stripe.com,api.resend.com oxact start
```

:::nota No `npm run dev`
O `dev` lê só `OXACT_SECRET`, `DATABASE_URL`, `OXACT_ALLOW_NET` e `OXACT_JS_RUNTIME`. Porta e host vêm das flags `--port` e `--host` (não de `PORT`/`HOST`). Em dev há sempre um isolate, os cookies saem sem `Secure`, não há ISR, e a CSP e a compressão ficam desligadas. Veja [CLI](cli).
:::

### `OXACT_SECRET`

A chave que assina o cookie de sessão. Gere uma vez e guarde como segredo:

```bash
$ openssl rand -base64 48
```

Com menos de 32 caracteres o servidor não sobe (`OXACT_SECRET: o segredo precisa de pelo menos 32 caracteres`). Trocar o segredo invalida todas as sessões abertas.

### `DATABASE_URL`

| Banco | Formato |
|---|---|
| SQLite | `sqlite:app.db` (relativo à pasta do processo) ou `sqlite:/data/app.db` |
| Postgres | `postgres://usuario:senha@host:5432/banco` (também `postgresql://`) |
| MySQL / MariaDB | `mysql://usuario:senha@host:3306/banco` (também `mariadb://`) |

O SQLite é criado se não existir, em modo WAL e com chaves estrangeiras ligadas. Sem `DATABASE_URL`, o app sobe normalmente e qualquer uso de `db` falha com `banco não configurado: defina DATABASE_URL (postgres://, sqlite: ou mysql://)`.

### `OXACT_ALLOW_NET`

Lista vazia nega todo `fetch` do servidor. Cada item é um host, com porta opcional:

```bash
$ env OXACT_ALLOW_NET=api.stripe.com,api.openai.com,localhost:8080 oxact start
```

`*` libera qualquer host. Prefira a lista: ela limita o estrago de uma dependência comprometida ou de uma URL controlada pelo usuário. A allowlist vale só para o código do servidor; o navegador não passa por ela.

### `OXACT_HTTP`

| Valor | Comportamento |
|---|---|
| `auto` | Cada isolate aceita as próprias conexões na sua thread. Com mais de um isolate, o Linux divide as conexões entre eles (`SO_REUSEPORT`). Fora do Linux, com mais de um isolate, cai para `shared`. |
| `isolates` | Hoje igual a `auto`, inclusive na volta para `shared` fora do Linux. |
| `shared` | Um servidor HTTP separado (threads do tokio) repassa as requisições aos isolates. |

O padrão é o mais rápido nos benchmarks do projeto. Use `shared` para comparar ou se algo depender de um único ponto de entrada.

### `TOKIO_WORKER_THREADS`

Sem a variável, o servidor usa metade dos isolates, no mínimo 2 e no máximo o número de CPUs. Raramente precisa mudar.

## Limites por isolate

Valores fixos, iguais em dev e produção. Não há variável para mudá-los.

| Limite | Valor | O que acontece ao passar |
|---|---|---|
| Heap do V8 | 512 MiB por isolate | O JS é interrompido e o isolate é recriado. |
| JS síncrono sem devolver o controle | 5 s | O JS é interrompido e o isolate é recriado. |
| Uma renderização, do início ao último byte | 30 s | A renderização é cancelada (`tempo da renderização esgotado`). |
| Renderizações intercaladas no mesmo isolate | 64 | As seguintes esperam. |

Quando um isolate é interrompido, todas as requisições em andamento nele recebem erro e o isolate sobe de novo a partir do snapshot. Veja [Depurar e diagnosticar](depuracao).

## Outros limites

| Limite | Valor |
|---|---|
| Corpo de uma server action | 1 MiB (acima disso, `413`) |
| Corpo de um route handler | 1 MiB (`bodyLimit`; acima disso, `413`) |
| Duração de um route handler | 30 s (`maxDuration`, até 1 h) |
| Rate limit padrão de uma action | 60 chamadas por minuto, por IP |
| Duração da sessão | 7 dias |
| Tamanho do cookie de sessão | ~3,8 KB (acima disso, a action responde `500`) |
| Cache em memória (dados, ISR, `<Cached>`) | 256 MiB por processo |
| Página guardada pelo ISR | até 5 MiB |
| Tempo para o cliente enviar os headers | 30 s |
| Conexões com o banco | `2 × isolates + 2` |

## Variáveis no código do app

O código do servidor roda sem APIs do Node: não existe `process.env` em tempo de execução. As variáveis desta página configuram o framework, não chegam ao JS. `process.env.NODE_ENV` é trocado por `"production"` no build.

## `oxact.config.ts`

As regras do app ficam num `oxact.config.ts` na raiz. O plugin do Vite o
avalia no Node, no build e no dev, e grava o resultado em
`dist/server/oxact.json` (o executável o leva embutido). O Rust aplica as
regras **sem rodar JS**.

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  redirects: [{ source: "/blog/:slug*", destination: "/docs/:slug*", permanent: true }],
  rewrites: [{ source: "/ajuda", destination: "/sobre" }],
  headers: [{ source: "/api/(.*)", headers: [{ key: "x-api", value: "1" }] }],
  trustedProxies: ["10.0.0.0/8"],
  routeHandlers: { rateLimit: { max: 120, perSeconds: 60 } },
});
```

| Campo | O que faz |
|---|---|
| `redirects` | `source` → `destination`: `308` com `permanent: true`, senão `307`, ou o `statusCode`. A query segue junto. |
| `rewrites` | Renderiza outra rota do app sem mudar a URL. Uma lista é `afterFiles`; ou `{ beforeFiles, afterFiles, fallback }`. Só destinos internos. |
| `headers` | Headers em toda resposta que casar: páginas, arquivos e route handlers. |
| `trailingSlash` | `false`: `/a/` → `/a` (`308`); `true`: `/a` → `/a/`. Sem o campo, as duas formas valem. |
| `i18n` | `{ locales, defaultLocale, prefixDefault?, localeDetection?, cookie?, param?, domains? }`: negociação e prefixo do locale em Rust ([i18n](i18n)). |
| `trustedProxies` | Proxies (CIDR ou IP) cujo `X-Forwarded-For` vale para o IP do cliente. |
| `allowNet` | Hosts do `fetch` do servidor, somados a `OXACT_ALLOW_NET`. |
| `routeHandlers` | `bodyLimit` e `rateLimit` padrão dos [route handlers](route-handlers). |
| `server` | Opções HTTP: `compression`, `csp`, `frameOptions`, `referrerPolicy`, `hsts`, `rateLimit`. Ordem: flag ou variável de ambiente, depois a config, depois o padrão. |
| `images` | O `<Image>` e o otimizador: `remotePatterns`, `sizes` (e `deviceSizes`/`imageSizes`, que somam), `formats`, `qualities`, `minimumCacheTTL`, `warnAbove`, `maxPixels`, `maxInputBytes`. Veja [Imagens](imagens). |
| `inlineCss`, `autoHydrate`, `speculation`, `budgets` | Só o necessário por rota: teto do CSS inline, página sem JS, Speculation Rules e orçamento. Veja [Só o necessário](so-o-necessario). |
| `rsc` | `true` liga os React Server Components no app inteiro (só servidor → cliente). Veja [Server Components](rsc). O `oxact({ rsc })` do plugin vence. |
| `telemetry` | OpenTelemetry: `endpoint`, `serviceName`, `headers`, `sampleRate`, `enabled`. As variáveis `OTEL_*` vencem. Veja [Observabilidade](observabilidade). |
| `cache` | Cache compartilhado: `store` (`memory`, `redis`, `disk`), `maxMemory`, `redis: { url, prefix }`, `disk: { dir, maxBytes }`. Flags e variáveis vencem. Veja [Cache](cache#entre-replicas-e-restarts). |

Os campos podem ser funções, inclusive assíncronas (`async redirects() { … }`),
como no `next.config.js`.

### Precedência das opções HTTP

Para `server` e `trustedProxies`, a ordem é: flag de linha de comando ou
variável de ambiente (`--csp`, `OXACT_CSP`...), depois a config, depois o
padrão. Só conta como flag o que foi passado de fato: o valor padrão do
`npm start` não apaga a config. `trustedProxies` se soma ao
`OXACT_TRUSTED_PROXIES` em vez de substituí-lo. No dev, a seção `server` é
lida na partida.

### Precedência das opções de assets

Para `images`, `inlineCss`, `autoHydrate`, `speculation` e `budgets`: variável
de ambiente ou flag do build (`OXACT_AUTO_HYDRATE=0`,
`--strict-budgets`) vence `oxact({ ... })` no `vite.config.ts`, que vence
a config, que vence o padrão. Dentro de `images` e de `budgets`, a mistura é
campo a campo. O lugar recomendado é a config; as opções do plugin servem para
sobrescrever num teste ou num app só.

### Padrões

| Padrão | Casa | Parâmetro |
|---|---|---|
| `/blog/:slug` | `/blog/ola` | `slug = "ola"` |
| `/docs/:path*` | `/docs`, `/docs/a/b` | `path = ""`, `"a/b"` |
| `/docs/:path+` | `/docs/a/b`, não `/docs` | `path = "a/b"` |
| `/a/:x?` | `/a`, `/a/1` | `x = ""`, `"1"` |
| `/post/:id(\\d+)` | `/post/12`, não `/post/abc` | `id = "12"` |
| `/(.*)` | tudo | `0` |

No `destination` e nos valores de `headers`, `:nome` vira o valor capturado. A
barra final é opcional, e o ponto é literal.

`has` e `missing` condicionam a regra por `header`, `cookie`, `query` ou
`host`; `value` é uma expressão regular que casa o valor inteiro:

```ts
{ source: "/", destination: "/pt", has: [{ type: "header", key: "accept-language", value: "pt.*" }] }
```

### Ordem por requisição

1. barra final (`trailingSlash`) e `redirects`;
2. `rewrites.beforeFiles`;
3. arquivos estáticos e `public/`;
4. o [i18n](i18n): redirect para o prefixo ou rewrite para o locale;
5. [`app/proxy.ts`](proxy), nos caminhos do `matcher` (com e sem o prefixo do locale);
6. `rewrites.afterFiles` (quando a URL não é uma rota estática);
7. a rota, com a `policy` dela;
8. `rewrites.fallback` (quando nenhuma rota casou).

Os `headers` entram na resposta, venha ela de onde vier. Com `redirects` ou
`rewrites`, a navegação no cliente pergunta ao servidor antes de cada troca de
rota, para a mesma regra valer.

:::nota No dev e no build nativo
Em `npm run dev`, uma mudança na config vale na próxima requisição. O build
sem Node (`npm run build -- --native`) ainda não lê a config e falha se ela
existir.
:::
