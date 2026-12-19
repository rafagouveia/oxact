---
titulo: Tutorial
descricao: Uma lista de tarefas com SQLite, do app vazio ao executável em produção, com loader, action, ISR e revalidateTag.
---

Neste tutorial você constrói uma lista de tarefas com SQLite. No fim, o app tem
uma página com loader, uma rota dinâmica, duas server actions validadas pelo
Rust, cache de página (ISR) invalidado na hora e um executável de produção.

Prepare o clone como em [Instalação](instalacao) até gerar os pacotes locais. O SQLite usa um arquivo.

:::passos
### Crie o app

Na raiz do clone, rode

```bash
$ node "packages/create-oxact/bin/create.js" ../tarefas --local . --pm npm
$ cd ../tarefas
$ npm install
```

A CLI lê `DATABASE_URL` do ambiente. A primeira conexão cria `tarefas.db`. Deixe o servidor aberto durante o tutorial.

```bash
$ DATABASE_URL=sqlite:tarefas.db npm run dev
```

### Crie a primeira página

Uma pasta com `page.tsx` vira rota. Crie `/tarefas`:

```tsx app/tarefas/page.tsx
import { Link } from "@oxact/client";

export const metadata = { title: "Tarefas" };

export default function Tarefas() {
  return (
    <main>
      <h1>Tarefas</h1>
      <ul>
        <li>
          <Link href="/tarefas/1">Primeira tarefa</Link>
        </li>
      </ul>
    </main>
  );
}
```

No `app/layout.tsx`, troque o link do mural por um para a página nova:

```tsx app/layout.tsx
<Link href="/tarefas">Tarefas</Link>
```

Abra http://127.0.0.1:3000/tarefas. O `Link` navega sem recarregar a página.
O exemplo `app/mural` do template não é usado aqui; pode apagá-lo.

### Adicione uma rota dinâmica

Uma pasta entre colchetes captura um segmento da URL. O valor chega em
`params`:

```tsx app/tarefas/[id]/page.tsx
import { Link, type PageProps } from "@oxact/client";

export default function TarefaPage({ params }: PageProps) {
  return (
    <main>
      <h1>Tarefa {params.id}</h1>
      <Link href="/tarefas">Voltar</Link>
    </main>
  );
}
```

Clique em "Primeira tarefa": a URL `/tarefas/1` mostra "Tarefa 1".

### Leia do banco com um loader

Primeiro, um módulo com a tabela. Ele fica numa pasta privada (`_db`), que não
vira rota. O nível do módulo não pode acessar o banco (o build avalia o código
sem conexão), então a tabela é criada dentro de uma função, na primeira chamada.

```ts app/_db/index.ts
// Só o servidor importa esta pasta: page.server.ts e arquivos "use server".
import { db } from "@oxact/server/db";

export interface Tarefa {
  id: number;
  titulo: string;
  /** O SQLite guarda booleanos como 0 ou 1. */
  feita: number;
  criada_em: string;
}

let pronto: Promise<unknown> | undefined;

/** Cria a tabela na primeira chamada (o nível do módulo não acessa o banco). */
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

O loader fica em `page.server.ts`, que só existe no servidor. O que ele devolve
chega à página em `data`, já tipado:

```ts app/tarefas/page.server.ts
import { db } from "@oxact/server/db";
import { prepararBanco, type Tarefa } from "../_db";

export async function loader() {
  await prepararBanco();
  return { tarefas: await db.query<Tarefa>("select * from tarefas order by id desc") };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```

Na rota dinâmica, o loader recebe `params`. Se a tarefa não existe,
`notFound()` responde 404 com `app/not-found.tsx`:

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
      <p>{tarefa.feita ? "Feita" : "A fazer"} · criada em {tarefa.criada_em.slice(0, 10)}</p>
      <Link href="/tarefas">Voltar</Link>
    </main>
  );
}
```

A lista ainda está vazia; a próxima etapa cria as tarefas. Na primeira visita,
os dados vão embutidos no HTML. Na navegação pelo `Link`, vêm de
`GET /_oxact/data`. A [página de dados](dados) explica o resto do `db`.

### Grave com uma server action

Um arquivo com `"use server"` define as actions. Cada uma declara um schema Zod
e uma policy. O Rust confere origem, policy, limite de chamadas e o formato da
entrada antes de o seu código rodar.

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
    if (rowsAffected === 0) throw new ActionError("tarefa não encontrada");
  },
);
```

A página importa as actions como funções comuns. No navegador elas viram um
`POST`; o SQL nunca sai do servidor. Agora a lista usa o loader:

```tsx app/tarefas/page.tsx
import { isActionError, Link, type PageProps } from "@oxact/client";
import { type FormEvent, useState } from "react";
import { alternarTarefa, criarTarefa } from "./actions";
import type { Data } from "./page.server";

export const metadata = { title: "Tarefas" };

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
      setErro(isActionError(error) ? error.message : "erro inesperado");
    }
  }

  return (
    <main>
      <h1>Tarefas</h1>
      <form onSubmit={criar}>
        <input name="titulo" placeholder="Nova tarefa" />
        <button type="submit">Adicionar</button>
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

Crie algumas tarefas. A lista atualiza sozinha: depois de toda action
bem-sucedida, o framework recarrega os dados da rota atual. Tente um título com
duas letras: o Rust recusa com `422` antes de o JS rodar, e a página mostra
"dados inválidos".

:::aviso
Com `policy: "public"`, qualquer visitante grava. Num app de verdade, use
`policy: "authenticated"` e um login: veja [Sessão e login](sessao).
:::

### Ligue o cache da página (ISR)

A lista muda pouco e todo visitante vê a mesma. Exporte `cache` em
`page.server.ts` para o Rust guardar o HTML pronto e servi-lo sem tocar no V8:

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

Depois de 60 segundos, a versão antiga ainda é servida enquanto uma nova é
gerada em segundo plano. Quem tem sessão nunca recebe página do cache. Em
`npm run dev` não há ISR: você vai ver o cache na etapa de produção.

### Invalide o cache com `revalidateTag`

Com o ISR, uma tarefa nova só apareceria para os outros visitantes depois de
até 60 segundos. Para a mudança valer na hora, as actions invalidam a tag que a
página declarou:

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
    if (rowsAffected === 0) throw new ActionError("tarefa não encontrada");
    revalidateTag("tarefas");
  },
);
```

A próxima requisição a `/tarefas` gera a página de novo, já com a mudança.

### Gere o executável

Pare o servidor de desenvolvimento e rode:

:::pm
npm run build:binary
:::

A saída termina com um resumo:

```text
build
  bundle de servidor      323.7 KB
  snapshot do V8         2575.5 KB  (95 ms)
  cliente                 230.3 KB → 65.6 KB em brotli (13 arquivos, 267 ms)
  executável               86.9 MB  dist/app
  pronto em 1.0 s
```

Os números variam com a máquina. O `dist/app` contém o servidor, o snapshot do
V8 com o app, o bundle de servidor e os assets pré-comprimidos. Ele não precisa
de Node nem de `node_modules`.

### Rode em produção

```bash
$ env DATABASE_URL=sqlite:tarefas.db OXACT_SECRET="$(openssl rand -base64 48)" PORT=3000 ./dist/app --insecure-cookies
```

`OXACT_SECRET` assina os cookies de sessão; sem ele, as sessões não
sobrevivem a um restart. `--insecure-cookies` só serve para testar em HTTP
local: em produção, rode atrás de HTTPS e omita a flag.

Em outro terminal, veja o ISR pelo header `x-oxact-cache`:

```bash
$ curl -s -o /dev/null -D - http://127.0.0.1:3000/tarefas | grep -i "x-oxact-cache"
x-oxact-cache: MISS
$ curl -s -o /dev/null -D - http://127.0.0.1:3000/tarefas | grep -i "x-oxact-cache"
x-oxact-cache: HIT
```

Crie uma tarefa no navegador e repita o `curl`: o `revalidateTag` faz a próxima
resposta ser `MISS`, já com a tarefa nova, e as seguintes voltam a ser `HIT`.
:::

## Próximos passos

:::cartoes
- [Sessão e login](sessao) Troque `policy: "public"` por `"authenticated"`.
- [Dados e banco](dados) Drizzle, Kysely, transações e Postgres.
- [Cache e ISR](cache) `<Cached>` para trechos de páginas de quem está logado.
- [Deploy](deploy) O executável numa VPS ou num contêiner.
:::
