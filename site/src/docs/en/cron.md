---
titulo: Scheduled tasks
descricao: Scheduled tasks in app/cron/: a Rust scheduler, deadlines, no overlap, and a single replica with --cron-lock.
---

Each file in `app/cron/` is a task, named after the file. The scheduler is in
Rust; JS only runs at the task's scheduled time. Design decisions are in
`docs/adr/0016-websocket-cron-restart-e-sessao.md`.

```ts app/cron/clean-uploads.ts
import { db } from "@oxact/server/db";
import type { CronContext } from "@oxact/server/cron";

export const schedule = "*/15 * * * *"; // every 15 minutes (UTC)
export const timeout = 120; // seconds; default 60, max 3600

export default async function ({ scheduledAt, signal }: CronContext) {
  await db.execute("DELETE FROM uploads WHERE created_at < ?", [scheduledAt.getTime() - 86_400_000]);
}
```

## Expressions

| Format | Fields |
|---|---|
| 5 fields | `minute hour day month weekday` |
| 6 fields | `second minute hour day month weekday` |

Times are always in **UTC**. An expression accepts:

| Form | Example |
|---|---|
| Any value | `*` or `?` |
| Range | `1-5` |
| Step | `*/15`, `10-40/10`, `5/10` |
| List | `1,15,30` |
| Month by name | `jan` to `dec` |
| Weekday by name | `sun` to `sat` (Sunday is also `0` or `7`) |
| Shortcut | `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly` |

When both the day of the month **and** the weekday are restricted, either one
matches, like Linux cron. An invalid expression stops the server from starting.

## Guarantees

- **No overlap:** if the previous run is still going, the slot is skipped,
  counted and logged (`cron: execução anterior ainda rodando`).
- **Deadline:** past `timeout`, the run is aborted and counts as a failure.
  The `signal` tells the task to let go of whatever it's doing.
- **Logs:** every run logs its duration; failures and totals show up at
  shutdown (`cron: totais`).

## Several replicas

| Option | Effect |
|---|---|
| `--cron off` (or `OXACT_CRON=off`) | This replica doesn't run tasks |
| `--cron-lock <dir>` | Each slot runs on only one of the replicas that can see the directory |

`--cron-lock` keeps, under `flock`, the last slot each task ran. It works for
replicas on the same machine or on a shared disk that supports `flock`.

With the [Redis cache](cache#across-replicas-and-restarts) you need nothing
else: each slot becomes a `SET NX PX`, and only the replica that created it
runs. A second lock, held for the `timeout`, keeps the next slot from starting
on another replica while this one is still running. If Redis doesn't answer,
the slot is skipped: losing a run beats running it twice.

## Outside a request

A task has no request: `headers()`, `cookies()`, `getLocale()` and
`draftMode()` throw, and `isDraftRequest()` is `false`. The cache is the
regular one, never the preview one, even if the task runs during a draft
request in the same isolate (the context follows each one's `await` chain).
For a specific language, pass the locale explicitly.

## Where it runs

Cron runs in `npm start` and in the single executable. It doesn't run in
`npm run dev`.
