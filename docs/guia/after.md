# `after()`: trabalho depois da resposta

`after(fn)` agenda trabalho para depois que a resposta terminou de ser
enviada: registrar uma visita, mandar um evento de analytics, aquecer um
cache. O usuário não espera por ele.

```ts app/produtos/[id]/page.server.ts
import { after } from "@oxact/server/after";

export async function loader({ params }) {
  const produto = await buscar(params.id);
  after(() => registrarVisita(params.id)); // roda depois do último byte
  return produto;
}
```

Aceita uma função (síncrona ou `async`) ou uma promise já em andamento.

## Onde funciona

Na página e nos layouts (durante o render), no loader, em `generateMetadata`,
em server actions, em route handlers e no `app/proxy.ts`. Fora de uma
requisição (no topo de um módulo, por exemplo), lança um erro.

No modo RSC vale também em Server Components (no HTML e no Flight da
navegação).

## Quando roda

Quem decide é o Rust:

| Onde foi chamado | O lote roda quando |
|---|---|
| Página, loader, `generateMetadata`, route handler | o último byte da resposta saiu (no SSR em streaming, depois do último pedaço) ou o cliente desconectou |
| Server action, dados da navegação (`/_oxact/data`) | a resposta do JS chegou ao Rust (a resposta HTTP sai em seguida) |
| `app/proxy.ts` | o proxy decidiu (a página ou o route handler ainda vão rodar) |

Os callbacks de uma requisição rodam juntos, em paralelo, no mesmo isolate.
Um `after()` dentro de outro roda logo em seguida.

## Orçamento

- **Tempo**: cada lote tem 10 s (`Limits::after_timeout`). Estourado, o
  isolate deixa de esperar por ele: um aviso vai para o log e o span fica com
  erro. As promises que ainda estiverem pendentes não são canceladas, mas nada
  mais as segura (nem o encerramento do servidor).
- **CPU**: o JS síncrono do callback está sob o mesmo watchdog das
  renderizações (5 s por padrão): um laço infinito interrompe e recria o
  isolate, como em qualquer render.
- **Quantidade**: até 1024 lotes rodando ao mesmo tempo por isolate; acima
  disso, os novos são descartados com aviso.
- **Encerramento**: no SIGTERM, as conexões abertas terminam e os lotes delas
  entram na fila, mas o processo não espera a fila esvaziar: um lote que ainda
  não rodou quando o processo sai se perde. Para o que não pode se perder, use
  uma fila de verdade (o banco, por exemplo).

## Erros

Um callback que lança ou uma promise rejeitada não afeta a resposta (que já
saiu) nem os outros callbacks. A mensagem vai para o log (`after() falhou`) e,
com o [OpenTelemetry](observabilidade.md) ligado, para o span `after`, filho
do span da renderização.

## Contexto

O callback roda no contexto assíncrono em que foi registrado: `headers()` e
`cookies()` continuam valendo onde já valiam ao registrar (loader, route
handler, proxy). Chamar `after` não deixa a página dinâmica: o ISR continua.

## Diferenças para o Next

- Não existe a versão com `unstable_`; o import é
  `@oxact/server/after`.
- O prazo é do Rust (o Next depende do `waitUntil` da plataforma).
- Em server actions, o lote roda quando a resposta da action chega ao Rust, um
  instante antes de ela sair pela rede.
