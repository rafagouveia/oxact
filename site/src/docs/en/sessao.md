---
titulo: Session and sign-in
descricao: Sign-in and sign-out with session.signIn and signOut, the cookie signed by Rust, Argon2id passwords and role-based policies.
---

On this page you'll build a password login, show who is signed in and restrict actions by role. The session is a cookie signed by Rust; JS only asks for it to be created or deleted.

## How the session works

- An action calls `session.signIn(user, data)`. Rust signs the session and returns the `rr_session` cookie.
- On every request, Rust verifies the signature before any JS runs. A tampered, malformed or expired cookie counts as "no session".
- The page reads the session with `useSession()`; the loader and the action receive `session` already verified.

The cookie is sent with `HttpOnly`, `SameSite=Lax`, `Path=/` and, in production, `Secure`. The signature is HMAC-SHA256 and the session lasts 7 days.

:::aviso Signed, not encrypted
Users can read the cookie's contents, but they can't change them. Store in `data` only what the user is allowed to see: name, roles, id. Never a password, a token or someone else's data.
:::

The whole cookie must fit in about 3.8 KB. A larger session makes the action fail with an internal error.

## The secret: `OXACT_SECRET`

The signing key comes from `OXACT_SECRET`, with at least 32 characters.

```bash
$ openssl rand -base64 48
```

Without it, the server generates a random key on every start and warns in the log: sessions don't survive a restart. With more than one replica, all of them need the same secret.

In production the cookie requires HTTPS (`Secure`). To test the build over local HTTP, use `--insecure-cookies`. In `npm run dev` the cookie is already sent without `Secure`.

## Password login

Store the password hash, never the password. `hashPassword` and `verifyPassword` use Argon2id, computed in Rust off the event loop: the isolate keeps serving other requests while the hash is computed. `verifyPassword` returns `false` for a wrong password or a malformed hash.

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
    rateLimit: { max: 5, perSeconds: 60 }, // slows down brute force
  },
  async ({ usuario, senha }, { session }) => {
    const [conta] = await db.sql<Usuario>`select id, nome, hash, papel from usuarios where id = ${usuario}`;
    if (!conta || !(await verifyPassword(senha, conta.hash))) {
      throw new ActionError("invalid username or password");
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
      setErro(isActionError(e) ? e.message : "unexpected error");
    }
  }

  if (session) {
    return (
      <main>
        <p>Hello, {String(session.data.nome ?? session.user)}</p>
        <button type="button" onClick={() => sair({})}>Sign out</button>
      </main>
    );
  }
  return (
    <form onSubmit={onSubmit}>
      <input name="usuario" autoComplete="username" />
      <input name="senha" type="password" autoComplete="current-password" />
      <button type="submit">Sign in</button>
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
    await db.sql`insert into usuarios (id, nome, hash, papel) values (${usuario}, ${nome}, ${hash}, ${"reader"})`;
  },
);
```
:::

Note three details:

- `entrar` receives the `FormData` directly. Both fields are strings, so the schema matches.
- The error message is the same for an unknown user and a wrong password.
- After `signIn` or `signOut`, `useSession()` updates on its own and the route's data is reloaded. There's no page reload.

## Reading the session

| Where | How | Value |
|---|---|---|
| Component | `useSession()` from `@oxact/client` | `{ user, data }` or `null` |
| Loader | `({ session }: LoaderArgs)` | `{ user, data }` or `null` |
| Action | `(input, { session })` | `session.user` (or `null`), `session.data`, `signIn()`, `signOut()` |

```ts app/painel/page.server.ts
import { type LoaderArgs, redirect } from "@oxact/client";

export async function loader({ session }: LoaderArgs) {
  if (!session) redirect("/conta");
  return { nome: String(session.data.nome ?? session.user) };
}

export type Data = Awaited<ReturnType<typeof loader>>;
```

Hiding a button with `useSession()` is just UI. What actually enforces access is the action's policy and the check in the loader.

## Role-based policies

The `{ roles: [...] }` policy reads the `roles` list in `session.data`. Having at least one of the listed roles is enough.

```ts
session.signIn("ana", { nome: "Ana", roles: ["admin", "inventory"] });
```

| Policy | No session | Session, without the role | With the role |
|---|---|---|---|
| `"public"` | allowed | allowed | allowed |
| `"authenticated"` | 401 | allowed | allowed |
| `{ roles: ["admin"] }` | 401 | 403 | allowed |

Roles stay in the cookie until the next `signIn`. If you remove someone's role in the database, their current session keeps it until they sign out or it expires. For sensitive actions, also check the database inside the handler.

## Revoking sessions

```ts app/account/actions.ts
session.revoke();            // only this session, server-side: a copy of the cookie dies too
session.revokeAll();         // every session of the user, on every device
session.revokeAll("bia");    // another user's (e.g. in an admin action)
session.revokeAll(); session.signIn("ana");  // "sign out other devices"
```

Outside an action (route handler, cron), use `revokeAllSessions(user)` from `@oxact/server/actions`.

Every sign-in gets a `sid` and an issue time. The revocation list stores revoked `sid`s and, per user, a "revoked before" time. Each entry only lasts as long as the revoked session would have. A revoked cookie counts as "no session", is deleted on the next response and closes, with 1008, any [WebSocket](route-handlers#websocket) opened with it.

Where the list lives depends on the [cache](cache#across-replicas-and-restarts): with the default (memory), only in the process; it is handed to the new instance on a [restart with `--handoff`](deploy#zero-downtime-restart), but a plain restart loses it. With disk, it survives restarts. With Redis, it applies immediately on every replica (pub/sub) and survives restarts. Lookups always happen in memory: each replica keeps a copy, filled at boot.

## Rotating the secret without signing anyone out

The cookie carries the `kid`, an identifier derived from the key that signed it. To rotate:

```bash
$ env OXACT_SECRET="<new>" OXACT_PREVIOUS_SECRETS="<old>" oxact start
```

The new key signs; the old ones (up to 8, comma-separated) only verify. A cookie signed by an old key keeps working and comes back signed by the new one on the next response. Once the session lifetime (`--session-max-age`) has passed, drop the old secret: whatever is still signed with it stops working.

## Lifetime and renewal

| Flag | Variable | Effect |
|---|---|---|
| `--session-max-age <s>` | `OXACT_SESSION_MAX_AGE` | Session lifetime (default: 7 days). |
| `--session-sliding` | `OXACT_SESSION_SLIDING` | Past half its life, the cookie comes back with the full lifetime (same `sid`). |

With no rotation, renewal or revocations, the server doesn't read the cookie beyond what it already did.

## Session and cache

Users with a session never receive or generate an ISR page, and the HTML is sent with `cache-control: private, no-cache`. To speed up pages for signed-in users, use `<Cached>` on the fragments that are the same for everyone. See [Cache and ISR](cache).
