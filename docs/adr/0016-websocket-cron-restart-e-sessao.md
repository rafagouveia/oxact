# ADR-0016: WebSocket, cron, restart sem downtime e revogação de sessão

- Status: Aceito
- Data: 2026-11-21
- Fase: 15 (parte A)

## Contexto

Os route handlers do Next não fazem WebSocket, o Next não tem cron, e o
self-host dele não tem restart sem downtime nem revogação de sessão. Para nós
os quatro saem do mesmo lugar: o Rust já guarda o socket, o relógio e o
cookie, e o isolate só precisa rodar quando há trabalho de JS.

Quatro escolhas pediam decisão:

1. onde declarar o WebSocket e como as conexões convivem com os isolates;
2. onde declarar as tarefas de cron;
3. como a instância nova assume o tráfego;
4. como revogar e rotacionar sem estado no cookie.

## Decisão

### 1. WebSocket: `export const WEBSOCKET` num `route.ts`

```ts
// app/api/chat/route.ts
export const WEBSOCKET = defineWebSocket({ open, message, close, error });
```

**Por que no `route.ts` e não num `ws.ts`:** a rota já tem tudo o que o portão
precisa. A policy vale para o upgrade, o `rateLimit` vale para as conexões e
o caminho é o mesmo. Um `GET` comum na mesma URL continua sendo o route
handler, como no Bun e no Deno. Também não há convenção de arquivo nova nem
mudança no varredor de rotas do plugin.

**O Rust guarda a conexão** (upgrade do hyper e protocolo do
`tokio-tungstenite`). Junto com ela ficam os tópicos e o `ws.data`, um JSON de
até 64 KiB. O isolate só roda nos eventos (`oxact:ws`), com prazo por
evento. Uma conexão parada não custa nada ao JS.

**Qualquer isolate atende qualquer conexão.** O estado não fica na memória de
um isolate, porque um isolate pode ser recriado (pelo watchdog de CPU ou pelo
limite de heap) e, no dev, o módulo muda a cada HMR. Na prática há afinidade
fraca: no modo HTTP na thread do isolate (ADR-0012), a conexão vive na thread
que a aceitou, e os eventos vão para o isolate local enquanto ele não estiver
bem mais ocupado que os outros.

As mensagens de uma conexão são processadas em ordem, uma de cada vez. Isso dá
backpressure na entrada pelo próprio TCP. A saída tem um limite de bytes na
fila por conexão: quem passa dele é fechado com 1013, em vez de a fila
crescer.

**O portão de segurança, em Rust, antes do upgrade:**

- o handshake válido;
- a origem, contra cross-site WebSocket hijacking (sem `Origin`, ou seja, um
  cliente que não é navegador, passa);
- a policy da rota;
- o rate limit de conexões por IP;
- o teto de conexões por IP e por rota.

**Depois do upgrade:**

- frame e mensagem acima de `maxPayload`: close 1009;
- rate limit de mensagens por conexão: 1008;
- sessão revogada ou expirada: 1008, conferida a cada mensagem.

Pub/sub (`topic.publish`) fica num hub em Rust, compartilhado por todos os
isolates. Dá para publicar de qualquer código de servidor: route handler,
action ou cron.

### 2. Cron: `app/cron/<nome>.ts`

```ts
export const schedule = "*/5 * * * *";
export default async function ({ scheduledAt, signal }) { ... }
```

**Por que um arquivo por tarefa e não um campo na config:** a config é JSON
avaliado no Node (ADR-0015) e não carrega funções. O código da tarefa tem que
entrar no bundle de servidor de qualquer jeito, e o arquivo já dá o nome da
tarefa, o HMR e os tipos. O plugin gera um módulo virtual que só entra no
bundle de servidor.

**O agendador.** Há um laço `tokio` por tarefa, que chama o isolate
(`oxact:cron`) com prazo (padrão 60 s, máximo 1 h).

- **Sem sobreposição:** se a execução anterior ainda roda, o horário é pulado,
  contado e logado.
- **Horário:** expressões de 5 campos, ou 6 com os segundos, sempre em UTC.
  O parser é próprio (~200 linhas, com proptest).
- **Uma réplica só:** pelo trait `CronLock`. O `LocalLock` é o padrão. O
  `FileLock` (`--cron-lock <pasta>`) usa `flock` e guarda o último horário
  rodado de cada tarefa, então cada horário roda uma vez entre as réplicas que
  enxergam a pasta. Com o cache no Redis, o `StoreLock` usa `SET NX PX`
  (veja "Entre réplicas").

### 3. Restart sem downtime: passagem de fd, `oxact start --handoff`

A instância no ar atende um socket de controle Unix (0600, só do mesmo
usuário, conferido com `SO_PEERCRED`). O handoff segue estes passos:

1. A nova sobe o pool a partir do snapshot.
2. Ela pede ao socket de controle os mesmos sockets de escuta (`SCM_RIGHTS`,
   via `rustix`, sem `unsafe`) e a lista de revogação.
3. Ela começa a aceitar conexões e avisa a antiga.
4. Só então a antiga para de aceitar e drena:
   - fase 1: as respostas saem com `Connection: close`, e cada conexão
     keep-alive fecha depois da sua resposta, nunca no meio de um pedido;
   - fase 2: depois de 2 s, o hyper fecha as conexões ociosas e espera as
     ativas.
5. A antiga fecha os WebSockets com 1001, espera o `close` do JS e os cron em
   andamento, e sai.

**Por que não `SO_REUSEPORT` com um socket novo:** cada socket do grupo tem a
própria fila de accept. O que estava na fila do socket que fecha é perdido, e
o cliente vê um reset. Com o mesmo socket, a fila é uma só.

**Por que não `SIGUSR2` com re-exec:** o binário novo pode estar em outro
caminho (`./app-v2`), e o socket de controle não depende de quem é o
processo-pai. Um único comando serve em todo deploy: na primeira vez não há
ninguém para assumir, e a instância sobe do zero.

### 4. Sessão: `kid` no cookie e lista de revogação com prazo

- **O cookie:** passa a ser `<kid>.<payload>.<assinatura>`, com o `kid` dentro
  do que é assinado.
- **A chave atual assina**, e até 8 antigas (`OXACT_PREVIOUS_SECRETS`) só
  verificam. Um cookie de chave antiga volta assinado pela atual na próxima
  resposta.
- **O formato sem `kid`** continua aceito e é conferido com todas as chaves.
- **Cada login ganha `sid` e `iat`:**
  - `session.revoke()` revoga o `sid`;
  - `revokeAll(usuário)` revoga o que foi emitido antes de agora;
  - as entradas vivem só o tempo que a sessão revogada ainda viveria.
- **Onde fica a lista:** em memória, atrás do trait `RevocationStore`, e
  espelhada no `CacheStore` quando há um (veja "Entre réplicas"). No handoff,
  a lista passa da instância antiga para a nova.
- **A renovação deslizante** (`--session-sliding`) é opcional.
- **Custo no caminho quente:** sem rotação, sem renovação e sem revogações, o
  servidor nem lê o cookie fora do que já lia.

### 5. Entre réplicas, sobre o `CacheStore` da Fase 14

O trait `CacheStore` ganhou cinco métodos com implementação padrão vazia:
`publish_to` e `subscribe_to` (pub/sub num canal próprio, separado do das
invalidações do cache), `claim` e `release` (`SET NX PX`) e `scan` (os
registros com um prefixo). O Redis implementa todos; o disco, só `scan`; a
memória, nenhum. Com isso, em `crates/server/src/replicas.rs`:

| Parte | Com Redis | Com disco | Só memória |
|---|---|---|---|
| Lista de revogação | gravada no Redis, anunciada por pub/sub (vale na hora em todas as réplicas) e lida no boot | gravada no disco e lida no boot | por processo |
| Trava do cron | `SET NX PX` por horário, mais uma trava pela duração da execução | `--cron-lock` ou por processo | `--cron-lock` ou por processo |
| Tópicos do WebSocket | o `publish` vai às outras réplicas pelo canal `ws` | por processo | por processo |

A consulta da lista continua síncrona e em memória (o caminho quente não
espera o Redis): cada réplica mantém uma cópia. Se o Redis falha na hora de
travar um horário do cron, o horário é pulado: perder uma execução é melhor
que rodar duas.

### 6. Com o i18n e o draft mode da Fase 15D

- O upgrade passa pela negociação de locale e pelo proxy com o locale, como
  as páginas. O redirect do i18n vira rewrite interno, porque cliente
  WebSocket não segue redirect.
- O `open` recebe os mesmos headers confiáveis (locale e draft) que um route
  handler.
- O cookie `rr_draft` usa uma chave própria (`DraftKey`, outro rótulo do
  mesmo segredo) e só o segredo atual. Trocar o segredo encerra os previews
  abertos (eles duram um dia), mas não as sessões, que verificam com as
  chaves antigas. Nenhum dos dois cookies vale no lugar do outro (teste com
  proptest em `sessions.rs`).
- O cron roda fora de requisição: sem locale, sem draft e com o cache
  normal.

## Consequências

- Medido num build de release, com 1 isolate:
  - o WebSocket aguenta 10 000 conexões paradas, com ~16 KiB cada;
  - o eco chega a ~61 mil mensagens/s;
  - o fan-out de um tópico chega a ~800 mil entregas/s;
  - a instância nova assume os sockets ~50 ms depois do spawn;
  - em dois handoffs seguidos com 24 clientes em carga, nenhum pedido falhou.

  Os números estão em [BENCHMARKS.md](../BENCHMARKS.md).
- Sem Redis (nem disco), a lista de revogação fica por processo, e um
  restart comum (sem `--handoff`) a perde. O rate limit continua por processo
  em todos os casos.
- O `publish` devolve e o `subscribers()` contam só as conexões do processo,
  mesmo com Redis.
- O cron não roda em `oxact dev`; o WebSocket funciona no dev e em produção.
- O handoff só existe em Unix. Fora dele, `--handoff` recusa.
- Os horários do cron são em UTC: não há fuso por tarefa.

## Alternativas descartadas

- **Afinidade fixa de conexão a isolate:** deixaria o estado JS por conexão,
  mas um isolate recriado derrubaria todas as conexões dele, e o
  balanceamento travaria em quem abriu primeiro.
- **Um evento por frame sem ordem:** daria mais paralelismo, mas a ordem das
  mensagens é o que o código de app espera.
- **O crate `cron`:** usa outro formato (7 campos, segundos obrigatórios) e
  traz o `chrono` junto.
- **Lock do cron só enquanto a execução dura:** duas réplicas com relógios a
  50 ms de distância rodariam o mesmo horário duas vezes. Por isso o lock
  guarda o horário rodado.
