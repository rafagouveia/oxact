---
titulo: Observabilidade
descricao: Traces OpenTelemetry gerados no Rust, log de acesso em JSON e trabalho depois da resposta com after().
---

Nesta página você vai ligar os traces OpenTelemetry, escrever um log de acesso e agendar trabalho para depois da resposta. Os spans nascem no Rust: o app não instala SDK nenhum.

## Ligar o OpenTelemetry

Aponte para um coletor OTLP/HTTP (OpenTelemetry Collector, Jaeger, Tempo, Honeycomb…):

```bash
$ OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 OTEL_SERVICE_NAME=loja ./app
```

Ou na config. As variáveis `OTEL_*` vencem:

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  telemetry: {
    endpoint: "http://otel-collector:4318",
    serviceName: "loja",
    headers: { "x-honeycomb-team": process.env.HONEYCOMB_KEY ?? "" },
    sampleRate: 0.1,
  },
});
```

| Variável | Efeito |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Liga e define a base do coletor (`/v1/traces` é acrescentado). |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | URL completa só dos traces. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `chave=valor,chave2=valor2`. |
| `OTEL_SERVICE_NAME` | `service.name` (padrão Oxact). |
| `OTEL_TRACES_SAMPLER_ARG` | Fração amostrada, de 0 a 1. |
| `OTEL_SDK_DISABLED=true` | Desliga, mesmo com endpoint. |

O protocolo é HTTP com protobuf; gRPC não está incluído. Com `traceparent` na requisição, vale a amostragem de quem chamou. Os spans saem em lotes e o que falta é enviado no encerramento.

:::nota Custo
Desligado, cada ponto que criaria um span lê uma flag e segue. Os números estão no [guia de desempenho](desempenho).
:::

## Os spans

```text
GET /tarefas/[id]           requisição (server)
├─ proxy proxy              app/proxy.ts
├─ render                   SSR no isolate (render rsc: Flight + HTML)
│  ├─ SELECT postgresql     cada consulta do db (client)
│  ├─ cache.get             cache compartilhado
│  ├─ GET                   fetch de saída (client, leva o traceparent)
│  └─ after                 os callbacks de after()
POST
└─ action salvarTarefa
   ├─ security.csrf · security.policy · security.rate_limit · security.schema …
   └─ js action salvarTarefa
GET /_oxact/rsc/tarefas/[id]
└─ rsc /tarefas/[id]
   └─ render flight         navegação no modo RSC
GET /api/eco
└─ route handler /api/eco
   └─ handler
GET /api/chat                  (server)  upgrade de WebSocket
└─ ws.upgrade api/chat                    portão antes do 101 (accepted ou refused)
ws.open · ws.message · ws.close /api/chat um por evento (raiz)
└─ js oxact:ws                        o handler no isolate
cron limpar-envios                        uma execução (raiz: ok, failed ou timeout)
└─ js oxact:cron
handoff.take_over 0.0.0.0:3000            --handoff (inherited ou fresh); handoff.drain na antiga
```

| Span | Atributos principais |
|---|---|
| Requisição | `http.request.method`, `http.route`, `http.response.status_code`, `url.path`, `client.address` (IP real pelos proxies confiáveis), `user_agent.original`, `oxact.cache` (`HIT`, `STALE`, `MISS`), `oxact.ssr.first_byte_ms`; com i18n, `oxact.locale`, `oxact.i18n.outcome` (`pass`, `redirect`, `rewrite`), `oxact.i18n.source` (`cookie`, `accept-language`, `domain`, `path`, `default`, `plain`) e `oxact.i18n.location`; em preview, `oxact.draft = true` |
| Banco | `db.system.name`, `db.operation.name`, `db.query.text` (SQL parametrizada, sem valores) |
| Cache | `oxact.cache.operation`, `oxact.cache.key`, `oxact.cache.hit` |
| `fetch` | `http.request.method`, `url.full` (sem query nem credenciais), `server.address`, `http.response.status_code` |
| Etapa da action | `oxact.gate`, `oxact.gate.outcome` (`pass` ou `deny`) |

O span da requisição dura até o último byte, inclusive no streaming. O `traceparent` de entrada vira o pai dele, e todo `fetch` do servidor manda o `traceparent` adiante.

:::nota Sem AsyncLocalStorage
O isolate guarda o id da requisição no contexto assíncrono nativo do V8, que segue os `await`. Os wrappers de `db`, `cache` e `fetch` passam esse id ao Rust, que abre e fecha o span.
:::

## Log de acesso

```bash
$ ./app --access-log json
{"ts":"2026-11-21T20:43:47.259Z","method":"GET","path":"/","query":null,"status":200,"ms":3.17,"bytes":2849,"ip":"203.0.113.7","ua":"curl/8.18.0","cache":"HIT","trace_id":"21adc1bf…"}
```

Uma linha por requisição na saída padrão, gravada em lote por uma thread à parte. Os logs do servidor saem na mesma saída, em texto; as linhas de acesso são objetos JSON. `ip` vem dos [proxies confiáveis](seguranca#ip-do-cliente-atras-de-um-proxy); `ms` vai até o último byte; `trace_id` aparece com o OpenTelemetry ligado. Também vale `OXACT_ACCESS_LOG=json`.

## `after()`

Agenda trabalho para depois que a resposta saiu inteira:

```ts app/produtos/[id]/page.server.ts
import { after } from "@oxact/server/after";

export async function loader({ params }) {
  const produto = await buscar(params.id);
  after(() => registrarVisita(params.id));
  return produto;
}
```

- Vale na página, no loader, em `generateMetadata`, em actions, em route handlers e no proxy. Fora de uma requisição, lança erro.
- Na página e no route handler, roda depois do último byte (ou quando o cliente desconecta). Na action e no proxy, assim que o JS respondeu.
- Cada lote tem 10 s; estourado, o isolate deixa de esperar por ele. O JS síncrono continua sob o watchdog de CPU.
- Erros vão para o log e para o span `after`, nunca para a resposta.
- `headers()` e `cookies()` continuam valendo dentro do callback onde já valiam. Chamar `after` não tira a página do ISR.

## O que ainda não existe

- `instrumentation.ts` (`register()` e `onRequestError`).
- Spans criados pelo app com `@opentelemetry/api`.
- Métricas e logs por OTLP, e o transporte gRPC.
- No `npm run dev`, a seção `telemetry` da config: use as variáveis de ambiente.
