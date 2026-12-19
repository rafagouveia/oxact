# Dados: loaders e banco

## Loader

```ts
// app/tarefas/page.server.ts — o navegador nunca importa este arquivo
import type { LoaderArgs } from "@oxact/client";
import { db } from "@oxact/server/db";

export async function loader({ params, searchParams, session }: LoaderArgs) {
  return { tarefas: await db.sql`select * from tarefas where autor = ${session?.user}` };
}
export type Data = Awaited<ReturnType<typeof loader>>;
```

```tsx
// app/tarefas/page.tsx
import type { PageProps } from "@oxact/client";
import type { Data } from "./page.server";

export default function Tarefas({ data }: PageProps<Data>) { … }
```

- No SSR, o loader roda antes de renderizar e os dados vão embutidos no HTML.
- Na navegação no cliente, os dados vêm de `GET /_oxact/data`.
- Depois de toda action bem-sucedida, os dados da rota atual são recarregados.
- O resultado é normalizado para JSON (um `Date` vira string ISO).

## Headers e cookies da requisição

```ts
// page.server.ts, generateMetadata, route.ts ou proxy.ts
import { connection, cookies, headers } from "@oxact/server/headers";

const idioma = (await headers()).get("accept-language");
const tema = (await cookies()).get("tema")?.value;
await connection(); // "depende da requisição", sem ler nada
```

- A API é a de `next/headers`: `await headers()` ou `headers().get(...)`.
- Funciona no loader, em `generateMetadata`, nos route handlers e no proxy; no
  componente, só durante o SSR (no navegador ela lança). Para mostrar o valor
  numa página hidratada, leia no loader e passe em `data`.
- Quem lê fica **dinâmico**: a página sai com `cache-control: private,
  no-store` e não entra no ISR.
- O cookie de sessão (`rr_session`) e os headers do transporte nunca chegam ao
  JS. `cookies().set()` só vale em route handlers e no proxy.

## Banco

Defina `DATABASE_URL`: `sqlite:app.db`, `postgres://…` ou `mysql://…`. Pool,
TLS e credenciais ficam em Rust.

```ts
import { db } from "@oxact/server/db";

await db.query("select * from t where id = $1", [id]);  // linhas como objetos
await db.execute("delete from t where id = ?", [id]);   // { rowsAffected, lastInsertId }
await db.sql`select * from t where nome = ${nome}`;     // ${} sempre vira parâmetro
await db.transaction(async () => { … });                // tudo na mesma conexão
```

Postgres: os parâmetros são convertidos para o tipo que o servidor inferiu, então
strings JSON entram em colunas `uuid`, `timestamptz`, `numeric`, `jsonb`, arrays.
`int8` acima de 2^53 e `numeric` voltam como string (sem perder precisão).

## Drizzle

```ts
import { drizzle } from "drizzle-orm/sqlite-proxy";   // ou pg-proxy / mysql-proxy
import { drizzleProxy } from "@oxact/server/drizzle";
export const orm = drizzle(drizzleProxy(), { schema });
```

Transações com Drizzle: `db.transaction(async () => { await orm.insert(…); … })`.

## Kysely

```ts
import { Kysely } from "kysely";
import { OxactDialect } from "@oxact/server/kysely";
export const kysely = new Kysely<DB>({ dialect: new OxactDialect({ dialect: "postgresql" }) });
```

Informe o `dialect` ao criar no nível do módulo (o build avalia o módulo sem
banco). Transações nativas do Kysely funcionam.

> Código de nível de módulo não pode acessar banco, cache ou rede: o snapshot do
> build é gerado sem eles. Faça o acesso dentro do loader/action.

>
> Formatadores `Intl` (moeda, datas) no nível do módulo funcionam: durante o
> build eles nascem preguiçosos e o objeto do ICU só é criado no primeiro uso.