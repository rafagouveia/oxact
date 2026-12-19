---
titulo: Observability
descricao: OpenTelemetry traces generated in Rust, a JSON access log, and work after the response with after().
---

On this page you will turn on OpenTelemetry traces, write an access log, and schedule work for after the response. Spans are created in Rust: the app installs no SDK.

## Turn on OpenTelemetry

Point it at an OTLP/HTTP collector (OpenTelemetry Collector, Jaeger, Tempo, Honeycomb…):

```bash
$ OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 OTEL_SERVICE_NAME=shop ./app
```

Or in the config. The `OTEL_*` variables win:

```ts oxact.config.ts
import { defineConfig } from "@oxact/vite";

export default defineConfig({
  telemetry: {
    endpoint: "http://otel-collector:4318",
    serviceName: "shop",
    headers: { "x-honeycomb-team": process.env.HONEYCOMB_KEY ?? "" },
    sampleRate: 0.1,
  },
});
```

| Variable | Effect |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Turns it on and sets the collector base (`/v1/traces` is appended). |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full URL for traces only. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `key=value,key2=value2`. |
| `OTEL_SERVICE_NAME` | `service.name` (default Oxact). |
| `OTEL_TRACES_SAMPLER_ARG` | Sampled fraction, from 0 to 1. |
| `OTEL_SDK_DISABLED=true` | Turns it off, even with an endpoint. |

The protocol is HTTP with protobuf; gRPC is not included. With a `traceparent` on the request, the caller's sampling decision wins. Spans are sent in batches, and whatever is left is flushed on shutdown.

:::nota Cost
When off, every point that would create a span reads a flag and moves on. The numbers are in the [performance guide](desempenho).
:::

## The spans

```text
GET /tasks/[id]             request (server)
├─ proxy proxy              app/proxy.ts
├─ render                   SSR in the isolate (render rsc: Flight + HTML)
│  ├─ SELECT postgresql     each db query (client)
│  ├─ cache.get             shared cache
│  ├─ GET                   outgoing fetch (client, carries the traceparent)
│  └─ after                 the after() callbacks
POST
└─ action saveTask
   ├─ security.csrf · security.policy · security.rate_limit · security.schema …
   └─ js action saveTask
GET /_oxact/rsc/tasks/[id]
└─ rsc /tasks/[id]
   └─ render flight         navigation in RSC mode
GET /api/echo
└─ route handler /api/echo
   └─ handler
GET /api/chat               WebSocket upgrade (server)
└─ ws.upgrade api/chat      gate before the 101 (accepted or refused)
ws.open · ws.message · ws.close /api/chat   one per event (root)
└─ js oxact:ws
cron clean-uploads          one run (root: ok, failed or timeout)
└─ js oxact:cron
handoff.take_over 0.0.0.0:3000   --handoff (inherited or fresh); handoff.drain on the old one
```

| Span | Main attributes |
|---|---|
| Request | `http.request.method`, `http.route`, `http.response.status_code`, `url.path`, `client.address` (real IP through trusted proxies), `user_agent.original`, `oxact.cache` (`HIT`, `STALE`, `MISS`), `oxact.ssr.first_byte_ms`; with i18n, `oxact.locale`, `oxact.i18n.outcome` (`pass`, `redirect`, `rewrite`), `oxact.i18n.source` (`cookie`, `accept-language`, `domain`, `path`, `default`, `plain`) and `oxact.i18n.location`; in preview, `oxact.draft = true` |
| Database | `db.system.name`, `db.operation.name`, `db.query.text` (parameterized SQL, no values) |
| Cache | `oxact.cache.operation`, `oxact.cache.key`, `oxact.cache.hit` |
| `fetch` | `http.request.method`, `url.full` (no query or credentials), `server.address`, `http.response.status_code` |
| Action step | `oxact.gate`, `oxact.gate.outcome` (`pass` or `deny`) |

The request span lasts until the last byte, streaming included. The incoming `traceparent` becomes its parent, and every server `fetch` passes the `traceparent` along.

:::nota No AsyncLocalStorage
The isolate keeps the request id in V8's native async context, which follows `await`. The `db`, `cache` and `fetch` wrappers hand that id to Rust, which opens and closes the span.
:::

## Access log

```bash
$ ./app --access-log json
{"ts":"2026-11-21T20:43:47.259Z","method":"GET","path":"/","query":null,"status":200,"ms":3.17,"bytes":2849,"ip":"203.0.113.7","ua":"curl/8.18.0","cache":"HIT","trace_id":"21adc1bf…"}
```

One line per request on standard output, written in batches by a separate thread. Server logs go to the same output as plain text; access lines are JSON objects. `ip` comes from the [trusted proxies](seguranca#client-ip-behind-a-proxy); `ms` runs until the last byte; `trace_id` shows up with OpenTelemetry on. `OXACT_ACCESS_LOG=json` works too.

## `after()`

Schedules work for after the response has been fully sent:

```ts app/products/[id]/page.server.ts
import { after } from "@oxact/server/after";

export async function loader({ params }) {
  const product = await find(params.id);
  after(() => recordVisit(params.id));
  return product;
}
```

- Works in the page, the loader, `generateMetadata`, actions, route handlers and the proxy. Outside a request, it throws.
- In pages and route handlers it runs after the last byte (or when the client disconnects). In actions and the proxy, as soon as the JS has answered.
- Each batch gets 10 s; past that, the isolate stops waiting for it. Synchronous JS stays under the CPU watchdog.
- Errors go to the log and to the `after` span, never to the response.
- `headers()` and `cookies()` keep working inside the callback wherever they already did. Calling `after` doesn't take the page out of ISR.

## Not there yet

- `instrumentation.ts` (`register()` and `onRequestError`).
- App-created spans with `@opentelemetry/api`.
- Metrics and logs over OTLP, and the gRPC transport.
- In `npm run dev`, the `telemetry` config section: use the environment variables.
