# Configuração

Duas fontes: `oxact.config.ts` (regras do app, no build) e variáveis de
ambiente ou flags do `oxact start` / executável do app (o ambiente).

| Variável | Flag | Padrão | Uso |
|---|---|---|---|
| `PORT` | `--port` | `3000` | Porta HTTP |
| `HOST` | `--host` | `127.0.0.1` | Interface (`0.0.0.0` em contêiner) |
| `OXACT_WORKERS` | `--workers` | núcleos | Isolates V8 |
| `OXACT_SECRET` | `--secret` | aleatório | Chave das sessões (32+ caracteres) |
| `DATABASE_URL` | `--database-url` | — | `sqlite:`, `postgres://`, `mysql://` |
| `OXACT_ALLOW_NET` | `--allow-net` | nenhum | Hosts do `fetch` (`*` = todos) |
| — | `--insecure-cookies` | desligado | Cookies sem `Secure` (HTTP local) |
| `OXACT_HTTP` | `--http` | `auto` | `shared`, `isolates` ou `auto` (na thread de cada isolate; servidor separado no Windows e fora do Linux com vários isolates; [ADR-0012](../adr/0012-http-na-thread-do-isolate-por-padrao.md)) |
| `OXACT_TRUSTED_PROXIES` | `--trusted-proxies` | nenhum | CIDRs ou IPs dos proxies (`10.0.0.0/8,::1`) cujo `X-Forwarded-For` vale para o IP do cliente |
| `OXACT_COMPRESSION` | `--compression` | `on` | `off` desliga a compressão do HTML (quando a CDN ou o proxy já comprime) |
| `OXACT_COMPRESSION_MIN_BYTES` | `--compression-min-bytes` | `1024` | Respostas completas menores saem sem compressão |
| `OXACT_CSP` | `--csp` | `strict` | Content-Security-Policy com nonce: `strict`, `report-only` ou `off` |
| `OXACT_CSP_POLICY` | `--csp-policy` | — | Política própria; `{nonce}` vira o nonce da resposta |
| `OXACT_FRAME_OPTIONS` | `--frame-options` | `sameorigin` | `X-Frame-Options` e `frame-ancestors`: `sameorigin`, `deny` ou `off` |
| `OXACT_HSTS` | `--hsts` | desligado | `Strict-Transport-Security: max-age=<segundos>; includeSubDomains` |
| `OXACT_RATE_LIMIT` | `--rate-limit` | desligado | Rate limit por IP em todas as rotas menos os estáticos (`300/60` = 300 por minuto) |
| `OXACT_ACCESS_LOG` | `--access-log` | `off` | `json`: uma linha por requisição na saída padrão ([observabilidade](observabilidade.md)) |
| `OXACT_CACHE_STORE` | `--cache-store` | `memory` | Cache compartilhado: `memory`, `redis` ou `disk` ([cache distribuído](cache-distribuido.md)) |
| `REDIS_URL` | `--redis-url` | — | Redis do cache; sozinha, já liga o `redis` |
| `OXACT_CACHE_DIR` | `--cache-dir` | — | Pasta do cache em disco (ISR persistente); sozinha, já liga o `disk` |
| `OXACT_CACHE_MAX_MEMORY` | `--cache-max-memory` | 256 MiB | Limite do cache em memória (bytes) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | — | Liga o OpenTelemetry (OTLP/HTTP); ver as outras `OTEL_*` em [observabilidade](observabilidade.md) |
| `OXACT_JS_RUNTIME` | — | `node`, senão `bun` | Runtime que roda o Vite no `dev` e no `build` (caminho de um executável) |
| `OXACT_V8_FLAGS` | — | — | Diagnóstico (ex.: `--trace-gc`) |
| `RUST_LOG` | — | `info` | Nível de log |

No Windows, use `--http auto` ou `--http shared`. O modo `isolates` é recusado antes de iniciar o servidor.

Essas opções formam o `HttpOptions` do servidor (`crates/server/src/options.rs`).
No `oxact dev` a CSP e a compressão ficam desligadas; os outros headers de
segurança valem.

Limites por isolate (padrões): 512 MiB de heap, 5 s de JS síncrono, 30 s por
renderização, 64 renderizações intercaladas, 10 s por lote de
[`after()`](after.md).

## `oxact.config.ts`

Na raiz do app ([ADR-0015](../adr/0015-config-em-oxact-config-ts.md)). O
plugin do Vite avalia o arquivo no Node, no build e no dev, e grava o resultado
em `dist/server/oxact.json` (o executável o leva embutido). O Rust aplica
as regras **sem rodar JS**.

```ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  redirects: [{ source: "/blog/:slug*", destination: "/docs/:slug*", permanent: true }],
  rewrites: [{ source: "/ajuda", destination: "/sobre" }],
  headers: [{ source: "/api/(.*)", headers: [{ key: "x-api", value: "1" }] }],
  trustedProxies: ["10.0.0.0/8"],
  allowNet: ["api.stripe.com"],
  routeHandlers: { bodyLimit: 2_000_000, rateLimit: { max: 120, perSeconds: 60 } },
  server: { csp: "strict", hsts: 31536000, compression: true },
  telemetry: { endpoint: "http://otel-collector:4318", serviceName: "loja" },
  cache: { store: "redis", redis: { url: "redis://cache:6379" } },
});
```

| Campo | O que faz |
|---|---|
| `redirects` | `source` → `destination` (308 com `permanent`, senão 307, ou `statusCode`). A query segue junto. |
| `rewrites` | Outra rota do app sem mudar a URL. Lista simples = `afterFiles`; ou `{ beforeFiles, afterFiles, fallback }`. Só destinos internos. |
| `headers` | Headers em toda resposta que casar (páginas, arquivos, route handlers). |
| `trailingSlash` | `false`: `/a/` → `/a` (308); `true`: o contrário. Sem o campo, as duas formas valem. |
| `i18n` | `{ locales, defaultLocale, prefixDefault?, localeDetection?, cookie?, param?, domains? }`: negociação e prefixo do locale em Rust ([i18n](i18n.md)). |
| `trustedProxies` | Proxies (CIDR ou IP) cujo `X-Forwarded-For` vale para o IP do cliente. |
| `allowNet` | Hosts do `fetch` do servidor, somados a `--allow-net`. |
| `routeHandlers` | Padrões de `bodyLimit` e `rateLimit` dos route handlers. |
| `server` | `compression`, `csp`, `frameOptions`, `referrerPolicy`, `hsts`, `rateLimit`: as opções HTTP do servidor (ver a ordem abaixo). |
| `images` | O `<Image>` e o otimizador: `remotePatterns`, `sizes` (e `deviceSizes`/`imageSizes`, que somam), `formats`, `qualities`, `minimumCacheTTL`, `warnAbove`, `maxPixels`, `maxInputBytes`. Veja [Imagens](imagens.md). |
| `inlineCss`, `autoHydrate`, `speculation`, `budgets` | Só o necessário por rota: teto do CSS inline, página sem JS, Speculation Rules e orçamento. Veja [Só o necessário](so-o-necessario.md). |
| `rsc` | `true` liga os React Server Components no app inteiro (só servidor → cliente). Veja [Server Components](rsc.md). O `oxact({ rsc })` do plugin vence. |
| `telemetry` | OpenTelemetry: `endpoint`, `serviceName`, `headers`, `sampleRate`, `enabled`. As variáveis `OTEL_*` vencem. Ver [observabilidade](observabilidade.md). |
| `cache` | Cache compartilhado: `store` (`memory`, `redis`, `disk`), `maxMemory`, `redis: { url, prefix }`, `disk: { dir, maxBytes }`. Flags e variáveis vencem. Ver [cache distribuído](cache-distribuido.md). |

**Precedência das opções de assets** (`images`, `inlineCss`, `autoHydrate`,
`speculation`, `budgets`): variável de ambiente ou flag do build vence
`oxact({ ... })` no `vite.config.ts`, que vence a config, que vence o
padrão; dentro de `images` e `budgets`, campo a campo.

**Precedência das opções HTTP** (`server` e `trustedProxies`): flag de linha
de comando ou variável de ambiente (`--csp`, `OXACT_CSP`...) vence a config,
que vence o padrão. Só conta como flag o que foi passado de fato: o valor
padrão do `oxact start` não apaga a config. `trustedProxies` não é
substituído, é somado: os da flag e os da config. No dev, a seção `server` é
lida na partida.

Padrões: `:nome` (um segmento), `:nome?`, `:nome*` (zero ou mais), `:nome+`,
`:nome(\\d+)` e `(.*)`. `has`/`missing` (`header`, `cookie`, `query`, `host`,
com `value` como expressão regular) condicionam a regra. A ordem por
requisição: barra final, `redirects`, `beforeFiles`, arquivos estáticos,
proxy, `afterFiles`, rota, `fallback`. Com `redirects` ou `rewrites`, a
navegação no cliente pergunta ao servidor antes de cada troca de rota.

Em dev, mudar a config vale na próxima requisição. O build nativo
(`--native`) ainda não lê a config e falha se ela existir.
