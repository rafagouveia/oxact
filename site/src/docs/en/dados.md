---
titulo: Database
descricao: Loaders in page.server.ts, when they run and how to query Postgres, SQLite or MySQL with db, Drizzle or Kysely.
---

On this page you'll load data on the server with a loader, hand it to the page with types and query the database with `db`, Drizzle or Kysely. The connection pool, TLS and credentials live in Rust; your code only sends SQL and parameters.

## Loader

Each route can have a `page.server.ts` next to its `page.tsx`. It exports a `loader` function that runs only on the server. The browser never imports this file, so it can use the database and secrets.

:::abas
```ts app/tarefas/page.server.ts
import type { LoaderArgs } from "@oxact/client";
import { db } from "@oxact/server/db";

export async function loader({ session }: LoaderArgs) {
  const tarefas = await db.sql<{ id: number; titulo: string }>`
    select id, titulo from tarefas where autor = ${session?.user ?? ""} order by id`;
  return { tarefas };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```
```tsx app/tarefas/page.tsx
import type { PageProps } from "@oxact/client";
import type { Data } from "./page.server";

export default function Tarefas({ data }: PageProps<Data>) {
  return (
    <ul>
      {data.tarefas.map((t) => (
        <li key={t.id}>{t.titulo}</li>
      ))}
    </ul>
  );
}
```
:::

The `Data` type comes from the loader itself. The page imports only the type (`import type`), so no server code ends up in the client bundle.

The loader receives `LoaderArgs`:

| Field | Type | What it is |
|---|---|---|
| `params` | `Params` | Dynamic segments: `[id]` becomes a string, `[...slug]` becomes a list. |
| `searchParams` | `URLSearchParams` | Query string. |
| `url` | `URL` | Full request URL. |
| `session` | `{ user, data }` or `null` | Session already verified by Rust. See [Session and login](sessao). |

Inside the loader, `notFound()` and `redirect()` from `@oxact/client` work just like in the page: they become a 404 or a redirect.

## When the loader runs

<div data-widget="fluxo-dados"></div>

- **First visit (SSR):** the loader runs before rendering. The data goes to the page and is embedded in the HTML for hydration.
- **Client-side navigation:** when you click a `<Link>`, the browser requests `GET /_oxact/data?url=/route`. Rust calls the same loader and returns JSON (with `cache-control: no-store`).
- **After a successful action:** the current route's data is reloaded automatically, through the same endpoint.
- **Cached page (ISR):** on a `HIT`, the loader doesn't run. See [Cache and ISR](cache).

A link's `prefetch` downloads only the route's modules, not the data: it may change before the click.

## What the loader can return

The result goes through `JSON.parse(JSON.stringify(value))` before it reaches the page. In practice:

- `Date` becomes an ISO 8601 string. The `Data` type still says `Date`, so convert it in the loader (`criadaEm.toISOString()`) to keep the types honest.
- `undefined` becomes `null`; functions disappear; `Map` and `Set` become `{}`.
- `bigint` throws. Convert it to `number` or `string`.

Return only what the page uses. Everything goes into the HTML and into every navigation.

## Request headers and cookies

`headers()`, `cookies()` and `connection()` have the `next/headers` API:

```ts app/stats/page.server.ts
import { cookies, headers } from "@oxact/server/headers";

export async function loader() {
  const language = (await headers()).get("accept-language") ?? "en";
  const theme = (await cookies()).get("theme")?.value ?? "light";
  return { language, theme };
}
```

- They work in the loader, in `generateMetadata`, in [route handlers](route-handlers)
  and in the [proxy](proxy). In a component, only during SSR: in the browser
  they throw. To show the value in a page that hydrates, read it in the loader
  and pass it in `data`.
- Both `await headers()` and `headers().get(...)` work.
- Whoever reads them becomes **dynamic**: the page goes out with
  `cache-control: private, no-store` and stays out of ISR. `await connection()`
  marks that without reading anything.
- The session cookie (`rr_session`) and the transport headers never reach JS.
  For the session, use the loader's `session`.
- `cookies().set()` only works in route handlers and in the proxy.

## Database: `db`

Set `DATABASE_URL` and use `db` from `@oxact/server/db`:

| Database | `DATABASE_URL` |
|---|---|
| SQLite | `sqlite:app.db` (creates the file if it doesn't exist; WAL and foreign keys enabled) |
| Postgres | `postgres://user:password@host/database` |
| MySQL / MariaDB | `mysql://user:password@host/database` |

```ts
import { db } from "@oxact/server/db";

// Inside a loader or an action:
// Template: each ${value} becomes a parameter, never SQL.
const minhas = await db.sql`select * from tarefas where autor = ${user}`;

// SQL with parameters: ? in SQLite and MySQL, $1, $2… in Postgres.
const linhas = await db.query<{ id: number }>("select id from tarefas where feita = ?", [false]);

// INSERT, UPDATE, DELETE and DDL.
const { rowsAffected, lastInsertId } = await db.execute("delete from tarefas where id = ?", [id]);

// Everything inside the function uses the same connection. Commits at the end; rolls back if it throws.
await db.transaction(async () => {
  await db.execute("update estoque set qtd = qtd - 1 where id = ?", [id]);
  await db.execute("insert into saidas (produto_id) values (?)", [id]);
});
```

| Method | Returns |
|---|---|
| `db.sql` (template) | Rows as objects. Picks the right placeholder for the database. |
| `db.query(sql, params)` | Rows as objects. |
| `db.values(sql, params)` | Rows as arrays, in column order. |
| `db.execute(sql, params)` | `{ rowsAffected, lastInsertId }`. |
| `db.transaction(fn)` | Whatever `fn` returns. Nesting reuses the outer transaction. |
| `db.dialect()` | `"sqlite"`, `"postgresql"` or `"mysql"`. |

Parameters accept JSON values. `Date` becomes ISO 8601, `undefined` becomes `null` and `bigint` becomes a string.

In Postgres, each parameter is converted to the type the server inferred: a string goes into a `uuid`, `timestamptz`, `numeric` or `jsonb` column without a cast. On the way back, `numeric` and `int8` values above 2^53 arrive as strings, so no precision is lost.

## Drizzle

Use Drizzle's proxy drivers (`sqlite-proxy`, `pg-proxy` or `mysql-proxy`) with `drizzleProxy()`:

```ts app/_db/index.ts
import { drizzleProxy } from "@oxact/server/drizzle";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema";

export const orm = drizzle(drizzleProxy(), { schema });
```

For transactions, wrap the queries in `db.transaction`. Drizzle's `orm.transaction` doesn't work here: the proxy rejects `begin`/`commit` and asks for `db.transaction`.

```ts
await db.transaction(async () => {
  const [produto] = await orm.insert(produtos).values(novo).returning({ id: produtos.id });
  await orm.insert(movimentacoes).values({ produtoId: produto.id, tipo: "criacao" });
});
```

## Kysely

```ts app/_db/kysely.ts
import { OxactDialect } from "@oxact/server/kysely";
import { Kysely } from "kysely";
import type { Database } from "./tipos";

export const kysely = new Kysely<Database>({
  dialect: new OxactDialect({ dialect: "sqlite" }), // or "postgresql" / "mysql"
});
```

Pass `dialect` when you create Kysely at module top level: the build evaluates the module without a database and would have no way to detect the dialect. Native transactions (`kysely.transaction().execute(…)`) work.

## No database at module top level

:::aviso The snapshot is created without a database
The production build evaluates the server code and saves a V8 snapshot (that's what lets the server start in milliseconds). At that point there is no database, cache or network. Module top-level code that accesses any of them fails the build.
:::

Create tables and load data inside the loader or the action. A simple pattern is to set things up once, on the first call:

```ts app/_db/index.ts
import { db } from "@oxact/server/db";

let pronto: Promise<void> | undefined;

export function prepararBanco(): Promise<void> {
  pronto ??= (async () => {
    await db.execute("create table if not exists tarefas (id integer primary key, titulo text not null)");
  })().catch((erro) => {
    pronto = undefined; // try again on the next request
    throw erro;
  });
  return pronto;
}

// In the loader: await prepararBanco();
```

Creating the Drizzle or Kysely client at module top level is allowed: they don't connect to anything until the first query. `Intl` formatters (currency, dates) also work at module top level.
