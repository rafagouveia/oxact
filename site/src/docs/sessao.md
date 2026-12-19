---
titulo: Sessão e login
descricao: Login e logout com session.signIn e signOut, o cookie assinado pelo Rust, senhas com Argon2id e policies por papel.
---

Nesta página você vai montar um login com senha, mostrar quem está logado e restringir actions por papel. A sessão é um cookie assinado pelo Rust; o JS só pede para criar ou apagar.

## Como a sessão funciona

- Uma action chama `session.signIn(usuario, dados)`. O Rust assina a sessão e devolve o cookie `rr_session`.
- Em toda requisição, o Rust confere a assinatura antes de qualquer JS. Cookie adulterado, malformado ou vencido conta como "sem sessão".
- A página lê a sessão com `useSession()`; o loader e a action recebem `session` já verificada.

O cookie sai com `HttpOnly`, `SameSite=Lax`, `Path=/` e, em produção, `Secure`. A assinatura é HMAC-SHA256 e a sessão vale 7 dias.

:::aviso Assinada, não criptografada
O usuário consegue ler o conteúdo do cookie, mas não alterá-lo. Guarde em `data` só o que ele pode ver: nome, papéis, id. Nunca senha, token ou dado de outra pessoa.
:::

O cookie inteiro precisa caber em cerca de 3,8 KB. Uma sessão maior que isso faz a action falhar com erro interno.

## O segredo: `OXACT_SECRET`

A chave de assinatura vem de `OXACT_SECRET`, com pelo menos 32 caracteres.

```bash
$ openssl rand -base64 48
```

Sem ela, o servidor gera uma chave aleatória a cada início e avisa no log: as sessões não sobrevivem a um restart. Com mais de uma réplica, todas precisam do mesmo segredo.

Em produção o cookie exige HTTPS (`Secure`). Para testar o build em HTTP local, use `--insecure-cookies`. Em `npm run dev` o cookie já sai sem `Secure`.

## Login com senha

Guarde o hash da senha, nunca a senha. `hashPassword` e `verifyPassword` usam Argon2id, calculado em Rust fora do event loop: o isolate segue atendendo outras requisições enquanto o hash é calculado. `verifyPassword` devolve `false` para senha errada ou hash malformado.

:::abas
```ts app/conta/actions.ts
"use server";

import { ActionError, action, verifyPassword } from "@oxact/server/actions";
import { db } from "@oxact/server/db";
import { z } from "zod";

interface Usuario {
  id: string;
  nome: string;
  hash: string;
  papel: string;
}

export const entrar = action(
  {
    input: z.object({
      usuario: z.string().trim().min(1).max(50),
      senha: z.string().min(1).max(200),
    }),
    policy: "public",
    rateLimit: { max: 5, perSeconds: 60 }, // freia força bruta
  },
  async ({ usuario, senha }, { session }) => {
    const [conta] = await db.sql<Usuario>`select id, nome, hash, papel from usuarios where id = ${usuario}`;
    if (!conta || !(await verifyPassword(senha, conta.hash))) {
      throw new ActionError("usuário ou senha inválidos");
    }
    session.signIn(conta.id, { nome: conta.nome, roles: [conta.papel] });
    return { nome: conta.nome };
  },
);

export const sair = action({ input: z.object({}), policy: "authenticated" }, (_input, { session }) => {
  session.signOut();
});
```
```tsx app/conta/page.tsx
import { isActionError, useSession } from "@oxact/client";
import { type FormEvent, useState } from "react";
import { entrar, sair } from "./actions";

export default function Conta() {
  const session = useSession();
  const [erro, setErro] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErro(null);
    try {
      await entrar(new FormData(event.currentTarget));
    } catch (e) {
      setErro(isActionError(e) ? e.message : "erro inesperado");
    }
  }

  if (session) {
    return (
      <main>
        <p>Olá, {String(session.data.nome ?? session.user)}</p>
        <button type="button" onClick={() => sair({})}>Sair</button>
      </main>
    );
  }
  return (
    <form onSubmit={onSubmit}>
      <input name="usuario" autoComplete="username" />
      <input name="senha" type="password" autoComplete="current-password" />
      <button type="submit">Entrar</button>
      {erro ? <p role="alert">{erro}</p> : null}
    </form>
  );
}
```
```ts app/conta/cadastro.ts
"use server";

import { action, hashPassword } from "@oxact/server/actions";
import { db } from "@oxact/server/db";
import { z } from "zod";

export const cadastrar = action(
  {
    input: z.object({ usuario: z.string().trim().min(3).max(50), nome: z.string().trim().min(1).max(80), senha: z.string().min(12).max(200) }),
    policy: { roles: ["admin"] },
  },
  async ({ usuario, nome, senha }) => {
    const hash = await hashPassword(senha);
    await db.sql`insert into usuarios (id, nome, hash, papel) values (${usuario}, ${nome}, ${hash}, ${"leitor"})`;
  },
);
```
:::

Repare em três detalhes:

- `entrar` recebe o `FormData` direto. Os dois campos são strings, então o schema bate.
- A mensagem de erro é a mesma para usuário inexistente e senha errada.
- Depois de `signIn` ou `signOut`, `useSession()` muda sozinho e os dados da rota são recarregados. Não há reload da página.

## Lendo a sessão

| Onde | Como | Valor |
|---|---|---|
| Componente | `useSession()` de `@oxact/client` | `{ user, data }` ou `null` |
| Loader | `({ session }: LoaderArgs)` | `{ user, data }` ou `null` |
| Action | `(input, { session })` | `session.user` (ou `null`), `session.data`, `signIn()`, `signOut()` |

```ts app/painel/page.server.ts
import { type LoaderArgs, redirect } from "@oxact/client";

export async function loader({ session }: LoaderArgs) {
  if (!session) redirect("/conta");
  return { nome: String(session.data.nome ?? session.user) };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```

Esconder um botão com `useSession()` é só interface. Quem garante o acesso é a policy da action e a checagem no loader.

## Policies por papel

A policy `{ roles: [...] }` lê a lista `roles` em `session.data`. Basta pelo menos um dos papéis da lista.

```ts
session.signIn("ana", { nome: "Ana", roles: ["admin", "estoque"] });
```

| Policy | Sem sessão | Com sessão, sem o papel | Com o papel |
|---|---|---|---|
| `"public"` | passa | passa | passa |
| `"authenticated"` | 401 | passa | passa |
| `{ roles: ["admin"] }` | 401 | 403 | passa |

Os papéis ficam no cookie até o próximo `signIn`. Se você tirar um papel de alguém no banco, a sessão atual continua com ele até sair ou vencer. Para ações sensíveis, confira também no banco dentro do handler.

## Revogar sessões

```ts app/conta/actions.ts
session.revoke();            // só esta sessão, no servidor: uma cópia do cookie também morre
session.revokeAll();         // todas as sessões do usuário, em todos os dispositivos
session.revokeAll("bia");    // as de outro usuário (ex.: numa action de admin)
session.revokeAll(); session.signIn("ana");  // "sair dos outros dispositivos"
```

Fora de uma action (route handler, cron), use `revokeAllSessions(usuário)` de `@oxact/server/actions`.

Cada login ganha um `sid` e a hora de emissão. A lista de revogação guarda os `sid` revogados e, por usuário, um "revogado antes de". Cada entrada só vale enquanto a sessão revogada ainda valeria. Cookie revogado vale como "sem sessão", é apagado na resposta seguinte e derruba com 1008 um [WebSocket](route-handlers#websocket) aberto com ele.

Onde a lista fica depende do [cache](cache#entre-replicas-e-restarts): com o padrão (memória), só no processo, e ela passa para a instância nova num [restart com `--handoff`](deploy#restart-sem-downtime), mas um restart comum a perde; com disco, ela sobrevive a restart; com Redis, ela vale na hora em todas as réplicas (pub/sub) e sobrevive a restart. A consulta é sempre em memória: cada réplica mantém uma cópia, preenchida no boot.

## Trocar o segredo sem derrubar ninguém

O cookie leva o `kid`, um identificador derivado da chave que o assinou. Para rotacionar:

```bash
$ env OXACT_SECRET="<novo>" OXACT_PREVIOUS_SECRETS="<antigo>" oxact start
```

A chave nova assina; as antigas (até 8, separadas por vírgula) só verificam. O cookie de uma chave antiga continua valendo e volta assinado pela nova na próxima resposta. Depois do prazo da sessão (`--session-max-age`), tire o segredo antigo: o que sobrou assinado por ele deixa de valer.

## Prazo e renovação

| Flag | Variável | Efeito |
|---|---|---|
| `--session-max-age <s>` | `OXACT_SESSION_MAX_AGE` | Tempo de vida da sessão (padrão: 7 dias). |
| `--session-sliding` | `OXACT_SESSION_SLIDING` | Passou da metade da vida, o cookie volta com o prazo inteiro (mesmo `sid`). |

Sem rotação, renovação nem revogação, o servidor nem lê o cookie fora do que já lia.

## Sessão e cache

Quem tem sessão nunca recebe nem gera página do ISR, e o HTML sai com `cache-control: private, no-cache`. Para acelerar páginas de quem está logado, use `<Cached>` nos trechos que são iguais para todos. Veja [Cache e ISR](cache).
