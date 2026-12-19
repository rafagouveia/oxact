---
titulo: Banco de dados
descricao: Loaders em page.server.ts, quando eles rodam e como consultar Postgres, SQLite ou MySQL com db, Drizzle ou Kysely.
---

Nesta página você vai carregar dados no servidor com um loader, entregá-los tipados à página e consultar o banco com `db`, Drizzle ou Kysely. O pool de conexões, o TLS e as credenciais ficam em Rust; o seu código só manda SQL e parâmetros.

## Loader

Cada rota pode ter um `page.server.ts` ao lado do `page.tsx`. Ele exporta uma função `loader` que roda só no servidor. O navegador nunca importa esse arquivo, então ele pode usar o banco e segredos.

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

O tipo `Data` sai do próprio loader. A página importa só o tipo (`import type`), então nenhum código do servidor entra no bundle do cliente.

O loader recebe `LoaderArgs`:

| Campo | Tipo | O que é |
|---|---|---|
| `params` | `Params` | Segmentos dinâmicos: `[id]` vira string, `[...slug]` vira lista. |
| `searchParams` | `URLSearchParams` | Query string. |
| `url` | `URL` | URL completa da requisição. |
| `session` | `{ user, data }` ou `null` | Sessão já verificada pelo Rust. Veja [Sessão e login](sessao). |

Dentro do loader, `notFound()` e `redirect()` de `@oxact/client` funcionam como na página: viram 404 ou redirecionamento.

## Quando o loader roda

<div data-widget="fluxo-dados"></div>

- **Primeira visita (SSR):** o loader roda antes da renderização. Os dados vão para a página e seguem embutidos no HTML para a hidratação.
- **Navegação no cliente:** ao clicar num `<Link>`, o navegador pede `GET /_oxact/data?url=/rota`. O Rust chama o mesmo loader e devolve JSON (com `cache-control: no-store`).
- **Depois de uma action bem-sucedida:** os dados da rota atual são recarregados sozinhos, pelo mesmo endpoint.
- **Página em cache (ISR):** num `HIT`, o loader não roda. Veja [Cache e ISR](cache).

O `prefetch` de um link baixa só os módulos da rota, não os dados: eles podem mudar até o clique.

## O que o loader pode devolver

O resultado passa por `JSON.parse(JSON.stringify(valor))` antes de chegar à página. Na prática:

- `Date` vira string ISO 8601. O tipo `Data` ainda diz `Date`, então converta no loader (`criadaEm.toISOString()`) para o tipo bater.
- `undefined` vira `null`; funções somem; `Map` e `Set` viram `{}`.
- `bigint` lança erro. Converta para `number` ou `string`.

Devolva só o que a página usa. Tudo vai no HTML e em cada navegação.

## Headers e cookies da requisição

`headers()`, `cookies()` e `connection()` têm a API de `next/headers`:

```ts app/stats/page.server.ts
import { cookies, headers } from "@oxact/server/headers";

export async function loader() {
  const idioma = (await headers()).get("accept-language") ?? "pt-BR";
  const tema = (await cookies()).get("tema")?.value ?? "claro";
  return { idioma, tema };
}
```

- Funcionam no loader, em `generateMetadata`, nos [route handlers](route-handlers)
  e no [proxy](proxy). No componente, só durante o SSR: no navegador elas
  lançam. Para mostrar o valor numa página que hidrata, leia no loader e passe
  em `data`.
- `await headers()` e `headers().get(...)` funcionam os dois.
- Quem lê fica **dinâmico**: a página sai com `cache-control: private,
  no-store` e não entra no ISR. `await connection()` marca isso sem ler nada.
- O cookie de sessão (`rr_session`) e os headers do transporte não chegam ao
  JS. Para a sessão, use o `session` do loader.
- `cookies().set()` só funciona em route handlers e no proxy.

## Banco: `db`

Defina `DATABASE_URL` e use `db` de `@oxact/server/db`:

| Banco | `DATABASE_URL` |
|---|---|
| SQLite | `sqlite:app.db` (cria o arquivo se não existir; WAL e chaves estrangeiras ligados) |
| Postgres | `postgres://usuario:senha@host/banco` |
| MySQL / MariaDB | `mysql://usuario:senha@host/banco` |

```ts
import { db } from "@oxact/server/db";

// Dentro de um loader ou de uma action:
// Template: cada ${valor} vira parâmetro, nunca SQL.
const minhas = await db.sql`select * from tarefas where autor = ${user}`;

// SQL com parâmetros: ? no SQLite e no MySQL, $1, $2… no Postgres.
const linhas = await db.query<{ id: number }>("select id from tarefas where feita = ?", [false]);

// INSERT, UPDATE, DELETE e DDL.
const { rowsAffected, lastInsertId } = await db.execute("delete from tarefas where id = ?", [id]);

// Tudo dentro da função usa a mesma conexão. Confirma no fim; desfaz se lançar.
await db.transaction(async () => {
  await db.execute("update estoque set qtd = qtd - 1 where id = ?", [id]);
  await db.execute("insert into saidas (produto_id) values (?)", [id]);
});
```

| Método | Devolve |
|---|---|
| `db.sql` (template) | Linhas como objetos. Escolhe o placeholder certo para o banco. |
| `db.query(sql, params)` | Linhas como objetos. |
| `db.values(sql, params)` | Linhas como listas, na ordem das colunas. |
| `db.execute(sql, params)` | `{ rowsAffected, lastInsertId }`. |
| `db.transaction(fn)` | O que `fn` devolver. Aninhar reaproveita a transação externa. |
| `db.dialect()` | `"sqlite"`, `"postgresql"` ou `"mysql"`. |

Parâmetros aceitam valores JSON. `Date` vira ISO 8601, `undefined` vira `null` e `bigint` vira string.

No Postgres, cada parâmetro é convertido para o tipo que o servidor inferiu: uma string entra numa coluna `uuid`, `timestamptz`, `numeric` ou `jsonb` sem cast. Na volta, `numeric` e `int8` acima de 2^53 chegam como string, para não perder precisão.

## Drizzle

Use os drivers proxy do Drizzle (`sqlite-proxy`, `pg-proxy` ou `mysql-proxy`) com `drizzleProxy()`:

```ts app/_db/index.ts
import { drizzleProxy } from "@oxact/server/drizzle";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema";

export const orm = drizzle(drizzleProxy(), { schema });
```

Para transações, envolva as consultas em `db.transaction`. O `orm.transaction` do Drizzle não funciona aqui: o proxy recusa `begin`/`commit` e pede `db.transaction`.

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
  dialect: new OxactDialect({ dialect: "sqlite" }), // ou "postgresql" / "mysql"
});
```

Informe `dialect` quando criar o Kysely no nível do módulo: o build avalia o módulo sem banco e não teria como descobrir o dialeto. As transações nativas (`kysely.transaction().execute(…)`) funcionam.

## Nada de banco no nível do módulo

:::aviso O snapshot é gerado sem banco
O build de produção avalia o código do servidor e grava um snapshot do V8 (é isso que faz o servidor subir em milissegundos). Nesse momento não há banco, cache nem rede. Código no nível do módulo que acessa algum deles falha no build.
:::

Crie tabelas e carregue dados dentro do loader ou da action. Um padrão simples é preparar uma vez, na primeira chamada:

```ts app/_db/index.ts
import { db } from "@oxact/server/db";

let pronto: Promise<void> | undefined;

export function prepararBanco(): Promise<void> {
  pronto ??= (async () => {
    await db.execute("create table if not exists tarefas (id integer primary key, titulo text not null)");
  })().catch((erro) => {
    pronto = undefined; // tenta de novo na próxima requisição
    throw erro;
  });
  return pronto;
}

// No loader: await prepararBanco();
```

Criar o cliente do Drizzle ou do Kysely no nível do módulo é permitido: eles não conectam nada até a primeira consulta. Formatadores `Intl` (moeda, datas) também funcionam no nível do módulo.
