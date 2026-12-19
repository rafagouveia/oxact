# Registro de decisões (ADR)

## Como o processo funciona

1. Uma dúvida nasce em [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md).
2. Quando há uma proposta, vira um ADR com status **Proposto**.
3. Ao ser confirmado, o ADR passa a **Aceito** e a dúvida sai do OPEN-QUESTIONS.
4. [ARCHITECTURE.md](../ARCHITECTURE.md) reflete apenas o estado atual. O que foi
   rejeitado **sai** de lá — o motivo fica guardado no ADR, para a discussão não
   voltar do zero.
5. Um ADR aceito nunca é reescrito: se a decisão mudar, cria-se um novo ADR e o
   antigo passa a **Substituído por ADR-XXXX**.

**Status possíveis:** Proposto · Aceito · Rejeitado · Substituído.

**O que merece ADR:** decisões estruturais (processo, motor, modelo de actions,
pipeline de dev, segurança). Escolhas de biblioteca pontuais (ex.: alocador, rate
limiter) ficam só na tabela de stack do ARCHITECTURE.md, com status próprio.

## Índice

| ADR | Título | Status |
|---|---|---|
| [0001](0001-processo-unico-rust-com-motor-js.md) | Processo único: Rust como host com motor JS embutido | Aceito |
| [0002](0002-motor-v8-via-deno-core.md) | Motor JS: V8 via `deno_core` | Aceito |
| [0003](0003-server-actions-ts-com-seguranca-rust.md) | Server actions em TS com camada de segurança em Rust | Aceito |
| [0004](0004-dev-loop-vite-alimentando-v8.md) | Dev loop: Vite (Rolldown) alimentando o V8 embutido | Aceito |
| [0005](0005-performance-como-requisito-verificavel.md) | Performance como requisito verificável | Aceito |
| [0006](0006-framework-reutilizavel-opinativo-em-camadas.md) | Framework reutilizável, opinativo no núcleo e extensível em camadas | Aceito |
| [0007](0007-compatibilidade-apis-web-e-drivers-rust.md) | Compatibilidade: APIs Web padrão, sem Node, bancos por drivers Rust | Aceito |
| [0008](0008-ssr-com-renderizador-de-streams-do-node.md) | SSR com o renderizador de streams do Node do React | Substituído por ADR-0011 |
| [0009](0009-onde-o-http-roda.md) | Onde o HTTP roda: servidor compartilhado ou na thread do isolate | Substituído por ADR-0012 |
| [0010](0010-build-sem-node.md) | Build de produção sem Node (Rolldown embutido) | Proposto |
| [0011](0011-ssr-com-a-build-de-strings-do-react.md) | SSR com a build de strings do React e um event loop sem esperas | Aceito |
| [0012](0012-http-na-thread-do-isolate-por-padrao.md) | HTTP na thread do isolate por padrão, servido direto pelo hyper | Aceito |
| [0013](0013-gerenciador-de-pacotes-livre.md) | O app escolhe o gerenciador de pacotes; o Vite roda no Node ou no Bun | Aceito |
| [0014](0014-react-server-components.md) | React Server Components só no sentido servidor → cliente, por app | Aceito |
| [0015](0015-config-em-oxact-config-ts.md) | Config do app em `oxact.config.ts`, aplicada em Rust como JSON | Aceito |
| [0016](0016-websocket-cron-restart-e-sessao.md) | WebSocket, cron, restart sem downtime e revogação de sessão | Aceito |
| [0017](0017-ppr-nativo.md) | PPR nativo, com o shell no cache do Rust e o resume no isolate | Aceito |

## Modelo

```markdown
# ADR-XXXX: Título

- Status: Proposto
- Data: AAAA-MM-DD

## Contexto
O problema e as restrições.

## Decisão
O que foi decidido, de forma direta.

## Alternativas descartadas
- Alternativa — por que não.

## Consequências
O que fica mais fácil, o que fica mais difícil, riscos.
```
