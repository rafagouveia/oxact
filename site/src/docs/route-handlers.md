---
titulo: APIs HTTP
descricao: Endpoints HTTP em route.ts com Request e Response da Web, streaming e SSE, com método, corpo, rate limit e CSRF checados no Rust.
---

Um `route.ts` numa pasta de `app/` vira um endpoint HTTP, como no Next. Use
para APIs, webhooks, OAuth e Server-Sent Events.

## Um endpoint

```ts app/api/eco/route.ts
import { cookies, headers } from "@oxact/server/headers";

export async function GET(request: Request) {
  const idioma = (await headers()).get("accept-language");
  return Response.json({ q: new URL(request.url).searchParams.get("q"), idioma });
}

export async function POST(request: Request) {
  const corpo = await request.json();
  (await cookies()).set("ultimo", String(corpo.id), { maxAge: 3600 });
  return Response.json({ recebido: corpo }, { status: 201 });
}
```

```bash
$ curl -s localhost:3000/api/eco?q=oi
{"q":"oi","idioma":null}
```

- Cada método exportado (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`,
  `OPTIONS`) recebe o `Request` e um contexto com `params` (uma promise, como
  no Next 15+). Ele devolve um `Response`.
- `HEAD` usa o `GET` quando não existe. `OPTIONS` sem handler responde `204`
  com o header `Allow`.
- Um método que o arquivo não exporta responde `405` com `Allow`, **no Rust**,
  sem rodar JS.
- `page.tsx` e `route.ts` na mesma pasta é erro de build.
- Route handlers não vão para o bundle do navegador.
- Sem `cache-control`, a resposta sai com `no-store`.

## O que o Rust checa antes

Nada do `route.ts` roda até tudo isto passar:

| Checagem | Padrão | Como ligar ou mudar | Resposta |
|---|---|---|---|
| Método | o que o arquivo exporta | — | `405` |
| Policy do layout e do arquivo | nenhuma | `export const policy = { type: "authenticated" }` | `401`/`403` |
| CSRF: mesma origem em `POST`, `PUT`, `PATCH` e `DELETE` | desligado | `export const csrf = true` | `403` |
| Rate limit por IP | desligado | `export const rateLimit = { max: 30, perSeconds: 60 }` | `429` com `Retry-After` |
| Tamanho do corpo | 1 MiB | `export const bodyLimit = 5_000_000` | `413` |
| Duração da resposta | 30 s | `export const maxDuration = 3600` (até 1 h) | fim da conexão |

O IP do rate limit só considera o `X-Forwarded-For` de proxies listados em
`trustedProxies`, no [oxact.config.ts](configuracao#oxact-config-ts).
Ali também ficam os padrões de todos os route handlers
(`routeHandlers: { bodyLimit, rateLimit }`).

## Streaming e SSE

O corpo do `Response` sai conforme o stream escreve, com backpressure. Os
headers saem assim que o handler devolve o `Response`, sem esperar o primeiro
pedaço:

```ts app/api/relogio/route.ts
export const maxDuration = 600;

export function GET() {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => controller.enqueue(encoder.encode(`data: ${Date.now()}\n\n`)), 1000);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
```

Quando o cliente fecha a conexão (ou o `maxDuration` vence), o stream é
cancelado, o `cancel()` roda e `request.signal` aborta.

## Cookies e headers

- `cookies().set(nome, valor, opções)` e `cookies().delete(nome)` definem
  cookies. Um `Set-Cookie` no próprio `Response` também funciona.
- Os dois caminhos passam pelo Rust, que monta o header: `HttpOnly` e
  `SameSite=Lax` por padrão, `Secure` como nos cookies de sessão, nome, valor e
  atributos validados (nada de injetar `; Domain=`), e o cookie de sessão
  (`rr_session`) recusado.
- O handler escolhe os headers da resposta: `content-type`, CORS, `etag`,
  `content-disposition`... Os do transporte (`content-length`,
  `transfer-encoding`, `connection`) ficam com o servidor.
- `headers()` devolve os headers da requisição sem o cookie de sessão.

## Sinais

`redirect()`, `notFound()`, `forbidden()` e `unauthorized()` funcionam dentro
do handler e respondem `307`, `404`, `403` e `401`.

## WebSocket {#websocket}

Um `route.ts` que exporta `WEBSOCKET` aceita conexões WebSocket na mesma URL.
Um `GET` comum continua indo para o `GET` do arquivo. O Rust guarda as
conexões, os tópicos e o `ws.data`; o JS só roda nos eventos. Decisões em
`docs/adr/0016-websocket-cron-restart-e-sessao.md`.

```ts app/api/chat/route.ts
import { defineWebSocket, publish } from "@oxact/server/websocket";

export const policy = { type: "authenticated" } as const; // vale para o upgrade

export const WEBSOCKET = defineWebSocket<{ nome: string }>({
  open(ws) {
    ws.data = { nome: ws.session!.user }; // guardado no Rust entre os eventos
    ws.subscribe("sala");
  },
  message(ws, mensagem) {
    // string, ou Uint8Array para mensagens binárias
    ws.publish("sala", `${ws.data.nome}: ${String(mensagem)}`); // para os outros
  },
  close(ws, code) {
    publish("sala", `${ws.data.nome} saiu (${code})`); // para todos
  },
  error(ws, error) {
    ws.send(`erro: ${(error as Error).message}`); // sem error(), a conexão fecha com 1011
  },
});
```

No navegador:

```ts
const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat`);
```

### O objeto `ws`

| Membro | O que faz |
|---|---|
| `ws.id` | Identificador da conexão no processo |
| `ws.url`, `ws.params` | A URL do upgrade e os parâmetros da rota |
| `ws.session` | A sessão de quando a conexão abriu |
| `ws.protocol` | O subprotocolo escolhido (`protocols`) |
| `ws.data` | Estado da conexão: JSON de até 64 KiB, guardado no Rust |
| `ws.send(dados)` | `false` se a conexão já fechou ou se a fila de saída estourou |
| `ws.close(código?, motivo?)` | Fecha a conexão |
| `ws.subscribe(tópico)` / `ws.unsubscribe(tópico)` | Entra ou sai de um tópico |
| `ws.publish(tópico, dados)` | Manda para os outros inscritos no tópico |

Fora de um evento, `publish(tópico, dados)` e `subscribers(tópico)`, do mesmo
módulo, servem em qualquer código de servidor: route handler, action ou cron.

### Isolates

**Qualquer isolate atende qualquer conexão.** Por isso, guarde o estado em
`ws.data` ou em tópicos, nunca numa variável de módulo: o isolate pode ser
recriado, e no dev o módulo muda a cada HMR.

As mensagens de uma conexão chegam ao JS **em ordem, uma de cada vez**. Cada
evento tem prazo (`timeout`, padrão 10 s); quem passa dele leva close 1011.

### Segurança e limites (no Rust)

**Antes do upgrade:**

- o handshake válido;
- a **origem**, que precisa ser a própria ou uma de `origins`, contra
  cross-site WebSocket hijacking. Clientes sem `Origin` (que não são
  navegador) passam;
- a **policy** da rota (401 ou 403);
- o `rateLimit` da rota, que vale para as conexões por IP (429);
- `maxConnectionsPerIp` (429) e `maxConnections` (503).

**Depois do upgrade:**

| Situação | Close |
|---|---|
| Mensagem ou frame acima de `maxPayload` | 1009 |
| Mais mensagens que `messageRateLimit` | 1008 |
| Sessão revogada ou expirada (conferida a cada mensagem) | 1008 |
| Fila de saída acima de `backpressureLimit` (cliente lento) | 1013 |
| Nada do cliente por `idleTimeout` (o servidor manda pings) | 1000 |
| O servidor encerrando (SIGTERM ou `--handoff`) | 1001 |

| Opção | Padrão |
|---|---|
| `maxPayload` | 64 KiB |
| `messageRateLimit` | 100 por segundo (`false` desliga) |
| `idleTimeout` | 120 s |
| `timeout` | 10 s por evento |
| `maxConnectionsPerIp` | 128 |
| `maxConnections` | 10 000 (por rota, no processo) |
| `backpressureLimit` | 1 MiB |
| `origins` | só a própria origem (`"*"` libera todas) |
| `protocols` | nenhum |

### i18n e draft mode

Um `route.ts` com `WEBSOCKET` dentro de `app/[lang]/` passa pela mesma
negociação de locale que as páginas, e pelo `app/proxy.ts` com o locale já
decidido. Uma diferença: onde a página levaria um `307` (por exemplo,
`/pt/chat` com `pt` como padrão), o upgrade segue direto para a rota, porque
um cliente WebSocket não segue redirect. No `open`, `getLocale()` e
`draftMode().isEnabled` valem como num route handler. Os headers internos
que um cliente mande (`x-oxact-locale`, `x-oxact-draft`) são
descartados antes.

### Encerramento

No SIGTERM (ou quando uma instância nova assume com `--handoff`), cada
conexão recebe close 1001. O `close` do JS roda, e o processo espera até 5 s
antes de sair.

### Limites atuais

- **Tópicos entre réplicas só com Redis:** com o [cache no Redis](cache#entre-replicas-e-restarts), o
  `publish` chega também às conexões das outras réplicas (pub/sub). O número
  que ele devolve e o `subscribers()` contam só as conexões deste processo.
  Sem Redis, os tópicos valem dentro do processo.
- **Headers só no open:** `headers()` e `cookies()` valem no `open`, com os
  headers do upgrade. Nas mensagens, não.
