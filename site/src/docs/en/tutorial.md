---
titulo: Tutorial
descricao: A to-do list with SQLite, from an empty app to a production executable, with a loader, actions, ISR and revalidateTag.
---

In this tutorial you build a to-do list with SQLite. By the end, the app has a
page with a loader, a dynamic route, two server actions validated by Rust, a
page cache (ISR) that is invalidated instantly and a production executable.

Follow [Installation](instalacao) through the local packaging step. SQLite stores data in a file.

:::passos
### Create the app

From the root of the clone, run

```bash
$ node "packages/create-oxact/bin/create.js" ../tarefas --local . --pm npm
$ cd ../tarefas
$ npm install
```

The CLI reads `DATABASE_URL` from your environment. The first connection creates `tarefas.db`. Leave the server running during the tutorial.

```bash
$ DATABASE_URL=sqlite:tarefas.db npm run dev
```

### Create the first page

A folder with a `page.tsx` becomes a route. Create `/tarefas`:

```tsx app/tarefas/page.tsx
import { Link } from "@oxact/client";

export const metadata = { title: "Tasks" };

export default function Tarefas() {
  return (
    <main>
      <h1>Tasks</h1>
      <ul>
        <li>
          <Link href="/tarefas/1">First task</Link>
        </li>
      </ul>
    </main>
  );
}
```

In `app/layout.tsx`, replace the link to the message board with one to the new
page:

```tsx app/layout.tsx
<Link href="/tarefas">Tasks</Link>
```

Open http://127.0.0.1:3000/tarefas. `Link` navigates without reloading the
page. The template's `app/mural` example isn't used here; you can delete it.

### Add a dynamic route

A folder in square brackets captures a URL segment. The value arrives in
`params`:

```tsx app/tarefas/[id]/page.tsx
import { Link, type PageProps } from "@oxact/client";

export default function TarefaPage({ params }: PageProps) {
  return (
    <main>
      <h1>Task {params.id}</h1>
      <Link href="/tarefas">Back</Link>
    </main>
  );
}
```

Click "First task": the URL `/tarefas/1` shows "Task 1".

### Read from the database with a loader

First, a module with the table. It lives in a private folder (`_db`), which
doesn't become a route. Module top-level code can't access the database (the
build evaluates the code without a connection), so the table is created inside
a function, on the first call.

```ts app/_db/index.ts
// Only the server imports this folder: page.server.ts and "use server" files.
import { db } from "@oxact/server/db";

export interface Tarefa {
  id: number;
  titulo: string;
  /** SQLite stores booleans as 0 or 1. */
  feita: number;
  criada_em: string;
}

let pronto: Promise<unknown> | undefined;

/** Creates the table on the first call (module top level can't access the database). */
export function prepararBanco() {
  pronto ??= db.execute(`create table if not exists tarefas (
    id integer primary key autoincrement,
    titulo text not null,
    feita integer not null default 0,
    criada_em text not null
  )`);
  return pronto;
}
```

The loader lives in `page.server.ts`, which exists only on the server. What it
returns reaches the page in `data`, already typed:

```ts app/tarefas/page.server.ts
import { db } from "@oxact/server/db";
import { prepararBanco, type Tarefa } from "../_db";

export async function loader() {
  await prepararBanco();
  return { tarefas: await db.query<Tarefa>("select * from tarefas order by id desc") };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```

In the dynamic route, the loader receives `params`. If the task doesn't exist,
`notFound()` responds with a 404 using `app/not-found.tsx`:

```ts app/tarefas/[id]/page.server.ts
import { type LoaderArgs, notFound } from "@oxact/client";
import { db } from "@oxact/server/db";
import { prepararBanco, type Tarefa } from "../../_db";

export async function loader({ params }: LoaderArgs) {
  await prepararBanco();
  const [tarefa] = await db.query<Tarefa>("select * from tarefas where id = ?", [Number(params.id)]);
  if (!tarefa) notFound();
  return { tarefa };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```

```tsx app/tarefas/[id]/page.tsx
import { Link, type PageProps } from "@oxact/client";
import type { Data } from "./page.server";

export default function TarefaPage({ data }: PageProps<Data>) {
  const { tarefa } = data;
  return (
    <main>
      <h1>{tarefa.titulo}</h1>
      <p>{tarefa.feita ? "Done" : "To do"} · created on {tarefa.criada_em.slice(0, 10)}</p>
      <Link href="/tarefas">Back</Link>
    </main>
  );
}
```

The list is still empty; the next step creates the tasks. On the first visit,
the data is embedded in the HTML. When navigating through `Link`, it comes from
`GET /_oxact/data`. The [data page](dados) covers the rest of `db`.

### Write with a server action

A file with `"use server"` defines the actions. Each one declares a Zod schema
and a policy. Rust checks the origin, the policy, the rate limit and the shape
of the input before your code runs.

```ts app/tarefas/actions.ts
"use server";

import { ActionError, action } from "@oxact/server/actions";
import { db } from "@oxact/server/db";
import { z } from "zod";
import { prepararBanco } from "../_db";

export const criarTarefa = action(
  {
    input: z.object({ titulo: z.string().trim().min(3).max(80) }),
    policy: "public",
    rateLimit: { max: 10, perSeconds: 60 },
  },
  async ({ titulo }) => {
    await prepararBanco();
    const { lastInsertId } = await db.execute(
      "insert into tarefas (titulo, criada_em) values (?, ?)",
      [titulo, new Date().toISOString()],
    );
    return { id: lastInsertId };
  },
);

export const alternarTarefa = action(
  { input: z.object({ id: z.number().int().positive() }), policy: "public" },
  async ({ id }) => {
    await prepararBanco();
    const { rowsAffected } = await db.execute("update tarefas set feita = 1 - feita where id = ?", [id]);
    if (rowsAffected === 0) throw new ActionError("task not found");
  },
);
```

The page imports the actions as regular functions. In the browser they become
a `POST`; the SQL never leaves the server. Now the list uses the loader:

```tsx app/tarefas/page.tsx
import { isActionError, Link, type PageProps } from "@oxact/client";
import { type FormEvent, useState } from "react";
import { alternarTarefa, criarTarefa } from "./actions";
import type { Data } from "./page.server";

export const metadata = { title: "Tasks" };

export default function Tarefas({ data }: PageProps<Data>) {
  const [erro, setErro] = useState<string | null>(null);

  async function criar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await criarTarefa({ titulo: String(new FormData(form).get("titulo") ?? "") });
      form.reset();
      setErro(null);
    } catch (error) {
      setErro(isActionError(error) ? error.message : "unexpected error");
    }
  }

  return (
    <main>
      <h1>Tasks</h1>
      <form onSubmit={criar}>
        <input name="titulo" placeholder="New task" />
        <button type="submit">Add</button>
      </form>
      {erro ? <p role="alert">{erro}</p> : null}
      <ul>
        {data.tarefas.map((tarefa) => (
          <li key={tarefa.id}>
            <input
              type="checkbox"
              checked={tarefa.feita === 1}
              onChange={() => alternarTarefa({ id: tarefa.id })}
            />{" "}
            <Link href={`/tarefas/${tarefa.id}`}>{tarefa.titulo}</Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

Create a few tasks. The list updates on its own: after every successful
action, the framework reloads the current route's data. Try a two-letter
title: Rust rejects it with `422` before any JS runs, and the page shows
"dados inválidos" (the framework's "invalid data" message).

:::aviso
With `policy: "public"`, any visitor can write. In a real app, use
`policy: "authenticated"` and a login: see [Session and login](sessao).
:::

### Turn on the page cache (ISR)

The list rarely changes and every visitor sees the same one. Export `cache` from
`page.server.ts` so Rust stores the rendered HTML and serves it without
touching V8:

```ts app/tarefas/page.server.ts
import type { PageCache } from "@oxact/client";
import { db } from "@oxact/server/db";
import { prepararBanco, type Tarefa } from "../_db";

export const cache: PageCache = { revalidate: 60, tags: ["tarefas"] };

export async function loader() {
  await prepararBanco();
  return { tarefas: await db.query<Tarefa>("select * from tarefas order by id desc") };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```

After 60 seconds, the old version is still served while a new one is generated
in the background. Users with a session never get a cached page. There is no
ISR in `npm run dev`: you'll see the cache in the production step.

### Invalidate the cache with `revalidateTag`

With ISR, a new task would only show up for other visitors after up to 60
seconds. To make the change apply immediately, the actions invalidate the tag
the page declared:

```ts app/tarefas/actions.ts
"use server";

import { ActionError, action } from "@oxact/server/actions";
import { revalidateTag } from "@oxact/server/cache";
import { db } from "@oxact/server/db";
import { z } from "zod";
import { prepararBanco } from "../_db";

export const criarTarefa = action(
  {
    input: z.object({ titulo: z.string().trim().min(3).max(80) }),
    policy: "public",
    rateLimit: { max: 10, perSeconds: 60 },
  },
  async ({ titulo }) => {
    await prepararBanco();
    const { lastInsertId } = await db.execute(
      "insert into tarefas (titulo, criada_em) values (?, ?)",
      [titulo, new Date().toISOString()],
    );
    revalidateTag("tarefas");
    return { id: lastInsertId };
  },
);

export const alternarTarefa = action(
  { input: z.object({ id: z.number().int().positive() }), policy: "public" },
  async ({ id }) => {
    await prepararBanco();
    const { rowsAffected } = await db.execute("update tarefas set feita = 1 - feita where id = ?", [id]);
    if (rowsAffected === 0) throw new ActionError("task not found");
    revalidateTag("tarefas");
  },
);
```

The next request to `/tarefas` renders the page again, with the change.

### Build the executable

Stop the development server and run:

:::pm
npm run build:binary
:::

The output ends with a summary:

```text
build
  bundle de servidor      323.7 KB
  snapshot do V8         2575.5 KB  (95 ms)
  cliente                 230.3 KB → 65.6 KB em brotli (13 arquivos, 267 ms)
  executável               86.9 MB  dist/app
  pronto em 1.0 s
```

The numbers vary by machine. `dist/app` contains the server, the V8 snapshot
with the app, the server bundle and the precompressed assets. It needs neither
Node nor `node_modules`.

### Run in production

```bash
$ env DATABASE_URL=sqlite:tarefas.db OXACT_SECRET="$(openssl rand -base64 48)" PORT=3000 ./dist/app --insecure-cookies
```

`OXACT_SECRET` signs the session cookies; without it, sessions don't
survive a restart. `--insecure-cookies` is only for testing over local HTTP: in
production, run behind HTTPS and leave the flag out.

In another terminal, watch ISR through the `x-oxact-cache` header:

```bash
$ curl -s -o /dev/null -D - http://127.0.0.1:3000/tarefas | grep -i "x-oxact-cache"
x-oxact-cache: MISS
$ curl -s -o /dev/null -D - http://127.0.0.1:3000/tarefas | grep -i "x-oxact-cache"
x-oxact-cache: HIT
```

Create a task in the browser and repeat the `curl`: `revalidateTag` makes the
next response a `MISS`, already with the new task, and the following ones go
back to `HIT`.
:::

## Next steps

:::cartoes
- [Session and login](sessao) Swap `policy: "public"` for `"authenticated"`.
- [Data and database](dados) Drizzle, Kysely, transactions and Postgres.
- [Cache and ISR](cache) `<Cached>` for fragments of pages for signed-in users.
- [Deploy](deploy) The executable on a VPS or in a container.
:::
