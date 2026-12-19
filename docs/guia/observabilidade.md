# Observabilidade: OpenTelemetry e log de acesso

O oxact exporta traces OpenTelemetry por OTLP/HTTP (protobuf) e, se você
pedir, escreve um log de acesso em JSON. Os spans nascem no Rust: o app não
instala SDK nenhum, e não há `AsyncLocalStorage` no JS.

## Ligar

Basta um coletor OTLP (o do OpenTelemetry, Jaeger, Tempo, Honeycomb, Datadog
Agent…):

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 OTEL_SERVICE_NAME=loja ./meu-app
```

Ou na config, com as variáveis `OTEL_*` vencendo:

```ts oxact.config.ts
export default defineConfig({
  telemetry: {
    endpoint: "http://otel-collector:4318", // `/v1/traces` é acrescentado
    serviceName: "loja",
    headers: { "x-honeycomb-team": process.env.HONEYCOMB_KEY ?? "" },
    sampleRate: 0.1, // 10% das requisições sem traceparent
  },
});
```

| Variável | Efeito |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Liga e define a base do coletor (`/v1/traces` é acrescentado) |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | URL completa só dos traces |
| `OTEL_EXPORTER_OTLP_HEADERS` | `chave=valor,chave2=valor2` |
| `OTEL_SERVICE_NAME` | `service.name` (padrão `oxact`) |
| `OTEL_TRACES_SAMPLER_ARG` | Fração amostrada, de 0 a 1 (padrão 1) |
| `OTEL_SDK_DISABLED=true` | Desliga, mesmo com endpoint |

A amostragem é *parent based*: com `traceparent` na requisição, vale a decisão
de quem chamou; sem ele, a fração acima. Os spans saem em lotes por uma thread
própria e o que falta é enviado ao encerrar (SIGTERM).

O protocolo é HTTP com protobuf. gRPC (porta 4317) não está incluído: traria o
`tonic` e o `h2` para o binário. Um OpenTelemetry Collector na frente faz a
ponte se o seu fornecedor só aceitar gRPC.

## Custo

Desligado, cada ponto que criaria um span confere uma flag atômica e segue; o
subscriber de logs usa só filtros de interesse estático, então os `debug!` do
hyper e do tokio continuam custando zero. Os números estão em
[BENCHMARKS.md](../BENCHMARKS.md#fase-14-telemetria-e-after).

## Os spans

```
GET /tarefas/[id]              (server)  requisição HTTP
├─ proxy proxy                            app/proxy.ts, se casar
├─ render                                 SSR no isolate ("render rsc" no modo RSC: Flight + HTML)
│  ├─ SELECT postgresql        (client)  cada consulta do `db`
│  ├─ cache.get / cache.load              cache compartilhado
│  ├─ GET                      (client)  fetch de saída (leva o traceparent)
│  └─ after                               os callbacks de after(), depois da resposta
├─ cache.load                  (client)  ISR no Redis/disco, quando falta na memória
POST                           (server)
└─ action salvarTarefa
   ├─ security.payload · security.csrf · security.content_type · security.action
   ├─ security.policy · security.rate_limit · security.json · security.schema
   └─ js action salvarTarefa              a action no isolate
GET /_oxact/rsc/tarefas/[id] (server)  navegação no modo RSC
└─ rsc /tarefas/[id]
   └─ render flight                       só o Flight
GET /api/eco                   (server)
└─ route handler /api/eco
   └─ handler                             o route.ts no isolate
GET /api/chat                  (server)  upgrade de WebSocket
└─ ws.upgrade api/chat                    portão antes do 101 (accepted ou refused)
ws.open · ws.message · ws.close /api/chat um por evento (raiz)
└─ js oxact:ws                        o handler no isolate
cron limpar-envios                        uma execução (raiz: ok, failed ou timeout)
└─ js oxact:cron
handoff.take_over 0.0.0.0:3000            --handoff (inherited ou fresh); handoff.drain na antiga
```

Atributos principais:

| Span | Atributos |
|---|---|
| Requisição | `http.request.method`, `http.route` (o padrão: `/tarefas/[id]`), `http.response.status_code`, `url.path`, `url.query`, `url.scheme`, `server.address`, `client.address` (o IP real, pelos proxies confiáveis), `network.peer.address`, `user_agent.original`, `http.response.body.size`, `oxact.cache` (`HIT`, `STALE`, `MISS`), `oxact.ssr.first_byte_ms`; com i18n, `oxact.locale`, `oxact.i18n.outcome` (`pass`, `redirect`, `rewrite`), `oxact.i18n.source` (`cookie`, `accept-language`, `domain`, `path`, `default`, `plain`) e `oxact.i18n.location`; em preview, `oxact.draft = true` |
| Banco | `db.system.name`, `db.operation.name`, `db.query.text` (a SQL parametrizada, sem valores, até 2 KB), `oxact.db.mode` |
| Cache | `oxact.cache.operation`, `oxact.cache.key`, `oxact.cache.hit` |
| `fetch` | `http.request.method`, `url.full` (sem query nem credenciais), `server.address`, `server.port`, `http.response.status_code` |
| Portão da action | `oxact.gate`, `oxact.gate.outcome` (`pass` ou `deny`) |

O span da requisição dura até o último byte do corpo, inclusive no SSR em
streaming. Erros (5xx, exceção no render, `after()` que falhou) marcam o span
com status `ERROR`; avisos e erros do log viram eventos do span em que
aconteceram.

### Propagação

- **Entrada**: o `traceparent` (W3C) da requisição vira o pai do span dela.
- **Saída**: todo `fetch` do servidor manda o `traceparent` do próprio span
  (se o app não tiver definido um).

### Como os spans do JS acham o pai sem `AsyncLocalStorage`

O bootstrap do isolate guarda o id da requisição no contexto assíncrono nativo
do V8 (o mesmo mecanismo que segue os `await` e que está por trás do
`AsyncLocalStorage` do Node), e os `setImmediate` do React o preservam. Os
wrappers de `db`, `cache` e `fetch` passam esse id a uma op do Rust, que abre e
fecha o span. Desligada a telemetria, os wrappers chamam uma op rápida que
responde `false` e seguem.

## Log de acesso

```bash
./meu-app --access-log json        # ou OXACT_ACCESS_LOG=json
```

Uma linha por requisição na saída padrão, escrita por uma thread à parte:

```json
{"ts":"2026-11-21T20:43:47.259Z","method":"GET","path":"/","query":null,"status":200,"ms":3.17,"bytes":2849,"ip":"203.0.113.7","ua":"curl/8.18.0","cache":"HIT","trace_id":"21adc1bf…"}
```

- `ip` é o do cliente, resolvido pelo `X-Forwarded-For` só de
  [proxies confiáveis](configuracao.md) (o mesmo do rate limit).
- `ms` vai até o último byte enviado.
- `trace_id` aparece com o OpenTelemetry ligado (para cruzar log e trace).

Os logs do servidor (`RUST_LOG`) também saem na saída padrão, em texto; cada
linha de acesso é um objeto JSON (começa com `{`). As linhas são gravadas em
lote a cada 25 ms e as que faltam saem no encerramento.

## O que ficou de fora

- **`instrumentation.ts`** (`register()` e `onRequestError`): não existe ainda.
  O plugin do Vite precisaria detectar o arquivo e o servidor precisaria
  chamá-lo no boot e em cada erro; ficou para uma fase seguinte. Erros de
  requisição já aparecem como status `ERROR` no span e no log.
- **Spans criados pelo app** (`@opentelemetry/api` dentro do isolate): não há
  SDK no JS. O que o app faz por `db`, `cache` e `fetch` já vira span.
- **Métricas e logs por OTLP**: só traces.
- **gRPC**: ver acima.
- No **`oxact dev`**, só com as variáveis de ambiente (a seção `telemetry`
  da config vale no `start` e no executável embutido).
