---
titulo: Tarefas agendadas
descricao: Tarefas agendadas em app/cron/: agendador em Rust, prazo, sem sobreposição e uma réplica só com --cron-lock.
---

Cada arquivo em `app/cron/` é uma tarefa, com o nome do arquivo. O agendador
é do Rust; o JS roda só no horário da tarefa. Decisões em
`docs/adr/0016-websocket-cron-restart-e-sessao.md`.

```ts app/cron/limpar-envios.ts
import { db } from "@oxact/server/db";
import type { CronContext } from "@oxact/server/cron";

export const schedule = "*/15 * * * *"; // a cada 15 minutos (UTC)
export const timeout = 120; // segundos; padrão 60, máximo 3600

export default async function ({ scheduledAt, signal }: CronContext) {
  await db.execute("DELETE FROM envios WHERE criado_em < ?", [scheduledAt.getTime() - 86_400_000]);
}
```

## Expressões

| Formato | Campos |
|---|---|
| 5 campos | `minuto hora dia mês dia-da-semana` |
| 6 campos | `segundo minuto hora dia mês dia-da-semana` |

Os horários são sempre em **UTC**. A expressão aceita:

| Forma | Exemplo |
|---|---|
| Qualquer valor | `*` ou `?` |
| Intervalo | `1-5` |
| Passo | `*/15`, `10-40/10`, `5/10` |
| Lista | `1,15,30` |
| Mês por nome | `jan` a `dec` |
| Dia da semana por nome | `sun` a `sat` (domingo também é `0` ou `7`) |
| Atalho | `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly` |

Com o dia do mês **e** o dia da semana restritos, vale qualquer um dos dois,
como no cron do Linux. Uma expressão inválida impede o servidor de subir.

## Garantias

- **Sem sobreposição:** se a execução anterior ainda roda, o horário é
  pulado, contado e logado (`cron: execução anterior ainda rodando`).
- **Prazo:** passou do `timeout`, a execução é abortada e conta como falha.
  O `signal` avisa a tarefa para soltar o que estiver fazendo.
- **Logs:** cada execução registra a duração; falhas e totais aparecem no
  encerramento (`cron: totais`).

## Várias réplicas

| Opção | Efeito |
|---|---|
| `--cron off` (ou `OXACT_CRON=off`) | Esta réplica não roda as tarefas |
| `--cron-lock <pasta>` | Cada horário roda numa só das réplicas que enxergam a pasta |

O `--cron-lock` guarda, sob `flock`, o último horário rodado de cada tarefa.
Serve para réplicas na mesma máquina ou num disco compartilhado com `flock`.

Com o [cache no Redis](cache#entre-replicas-e-restarts) não precisa de nada: cada horário vira um `SET NX PX`, e só a réplica que o criou roda; uma segunda trava, pelo `timeout`, impede que o horário seguinte comece em outra réplica com este ainda rodando. Se o Redis não responde, o horário é pulado: melhor perder uma execução que rodar duas.

## Fora de uma requisição

A tarefa não tem requisição: `headers()`, `cookies()`, `getLocale()` e
`draftMode()` lançam, e `isDraftRequest()` é `false`. O cache é o normal,
nunca o do preview, mesmo que a tarefa rode no meio de uma requisição em
draft no mesmo isolate (o contexto segue a cadeia de `await` de cada um).
Para um idioma específico, passe o locale explicitamente.

## Onde roda

O cron roda em `npm start` e no executável único. Não roda em
`npm run dev`.
