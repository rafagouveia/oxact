// Tarefas agendadas (Fase 15): `app/cron/<nome>.ts`. O agendador é do Rust
// (tokio); este módulo só lista as tarefas e roda uma quando o Rust chama
// (`oxact:cron-list` e `oxact:cron`).
//
//   // app/cron/limpar-sessoes.ts
//   export const schedule = "*/5 * * * *"; // a cada 5 minutos, em UTC
//   export const timeout = 30; // segundos (padrão: 60)
//   export default async function ({ scheduledAt }: CronContext) { ... }

/** O que a tarefa recebe. */
export interface CronContext {
  /** Nome da tarefa (o nome do arquivo). */
  name: string;
  /** O horário agendado (não o de agora: pode haver atraso de milissegundos). */
  scheduledAt: Date;
  /** Abortado quando o prazo (`timeout`) estoura. */
  signal: AbortSignal;
}

/** O que `app/cron/<nome>.ts` exporta. */
export interface CronModule {
  /** Cron de 5 campos (`min hora dia mês dia-da-semana`), ou 6 com os segundos na frente. UTC. */
  schedule: string;
  /** Segundos (padrão: 60; máximo: 3600). Estourou: a execução é abortada e conta como falha. */
  timeout?: number;
  default: (context: CronContext) => unknown;
}

/** Tabela gerada pelo plugin (`virtual:oxact/cron`): nome → módulo. */
export type CronTable = Record<string, CronModule>;

/** Só para os tipos: `export default defineCron(async ({ scheduledAt }) => {...})`. */
export function defineCron(run: (context: CronContext) => unknown): (context: CronContext) => unknown {
  return run;
}

export function cronList(table: CronTable): { name: string; schedule: string; timeout?: number }[] {
  return Object.entries(table).map(([name, module]) => {
    if (typeof module.schedule !== "string") throw new Error(`app/cron/${name}: exporte \`schedule\` (ex.: "*/5 * * * *")`);
    if (typeof module.default !== "function") throw new Error(`app/cron/${name}: exporte uma função default`);
    const entry: { name: string; schedule: string; timeout?: number } = { name, schedule: module.schedule };
    if (typeof module.timeout === "number") entry.timeout = module.timeout;
    return entry;
  });
}

/** Roda uma tarefa. `ok: false` conta como falha (o Rust registra). */
export async function runCron(table: CronTable, payload: { name: string; scheduledAt: number }): Promise<{ ok: boolean }> {
  const module = table[payload.name];
  if (!module) return { ok: false };
  // O Rust também corta no prazo; o sinal avisa a tarefa para soltar o que
  // estiver fazendo (ex.: um fetch).
  const abort = new AbortController();
  const seconds = typeof module.timeout === "number" && module.timeout > 0 ? Math.min(module.timeout, 3600) : 60;
  const timer = setTimeout(() => abort.abort(new DOMException("cron timed out", "TimeoutError")), seconds * 1000);
  try {
    await module.default({ name: payload.name, scheduledAt: new Date(payload.scheduledAt), signal: abort.signal });
    return { ok: true };
  } catch (error) {
    console.error(`cron ${payload.name} falhou:`, error);
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}
