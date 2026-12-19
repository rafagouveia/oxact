---
titulo: Actions and forms
descricao: Server functions called from the browser, with validation, policy and rate limit enforced by Rust before your code runs.
---

On this page you'll write a server action, call it from the browser with types and see what Rust checks before your code runs. An action is a TypeScript function that runs on the server; in the browser it becomes an HTTP call.

## Writing an action

Actions live in files that start with `"use server"`. Each export is created with `action()`, which takes the input schema (Zod 4), the policy and, optionally, a rate limit.

```ts app/tarefas/actions.ts
"use server";

import { ActionError, action } from "@oxact/server/actions";
import { revalidateTag } from "@oxact/server/cache";
import { db } from "@oxact/server/db";
import { z } from "zod";

export const criarTarefa = action(
  {
    input: z.object({ titulo: z.string().trim().min(3).max(80) }),
    policy: "authenticated",
    rateLimit: { max: 10, perSeconds: 60 },
  },
  async ({ titulo }, { session }) => {
    if (titulo.toLowerCase() === "forbidden") throw new ActionError("title not allowed");
    const { lastInsertId } = await db.execute(
      "insert into tarefas (titulo, autor) values (?, ?)",
      [titulo, session.user],
    );
    revalidateTag("tarefas");
    return { id: lastInsertId, titulo };
  },
);
```

| Option | Values | What it does |
|---|---|---|
| `input` | Zod 4 schema | Becomes a JSON Schema for Rust and is validated again in JS. |
| `policy` | `"public"`, `"authenticated"` or `{ roles: ["admin"] }` | Who can call it. Required: there's no action without a policy. |
| `rateLimit` | `{ max, perSeconds }` | Calls per IP to this action. Default: 60 per 60 seconds. |

The handler receives the already-validated input and `{ session }`. The session has `user`, `data`, `signIn()` and `signOut()` (see [Session and login](sessao)). Whatever it returns becomes JSON.

Rules for a `"use server"` file: only `export const name = action(…)`. `export default`, `export *` and re-exporting from another module are build errors.

### Schema limits

Rust validates the JSON Schema generated from Zod. Because of that:

- `.transform()` can't be represented in JSON Schema: in production the server won't start; in dev, the call returns 500.
- `z.coerce.number()` becomes `{ "type": "number" }`: a string `"5"` is rejected with 422. Convert it on the client before calling.
- Fields with `.default()` are still required for Rust. For an optional field, use `.optional()` and handle the missing value in the handler.
- Objects don't accept extra fields (`additionalProperties: false`).
- `.trim()` and refinements run in JS, after Rust.

## Calling from the browser

Import the action in a component and call it like a function. The input and return types come from the definition.

```tsx app/tarefas/nova-tarefa.tsx
import { isActionError } from "@oxact/client";
import { useState } from "react";
import { criarTarefa } from "./actions";

export function NovaTarefa() {
  const [mensagem, setMensagem] = useState<string | null>(null);

  async function criar(form: FormData) {
    try {
      const tarefa = await criarTarefa({ titulo: String(form.get("titulo") ?? "") });
      setMensagem(`"${tarefa.titulo}" created`);
    } catch (erro) {
      setMensagem(isActionError(erro) ? erro.message : "unexpected error");
    }
  }

  return (
    <form action={criar}>
      <input name="titulo" />
      <button type="submit">Create</button>
      {mensagem ? <p>{mensagem}</p> : null}
    </form>
  );
}
```

You can also pass the action directly: `<form action={criarTarefa}>`. The `FormData` becomes an object (repeated fields become a list) and the values arrive as strings. That fits string-only schemas; for numbers, convert first as in the example. The same goes for `useActionState`: the last `FormData` among the arguments is the input.

:::nota The action's code doesn't ship to the browser
In the client bundle, the entire `"use server"` module is replaced with a stub: a function that sends `POST /_oxact/action/<id>` with the `x-oxact-action: 1` header. The action's code and its imports (database, secrets) stay on the server.
:::

The call rejects with an `ActionError`. Use `isActionError(erro)` to check it and read:

- `erro.code`: `validation`, `unauthenticated`, `forbidden`, `rate_limited`, `csrf`, `not_found`, `bad_request`, `payload_too_large`, `action` or `internal`;
- `erro.message`: the message you threw with `new ActionError("…")`;
- `erro.issues`: a list of `{ path, message }` for validation errors, with `path` in the form `/titulo`.

Errors that aren't an `ActionError` show up in the server log and reach the browser only as `internal`, with no details.

## What Rust checks first

<div data-widget="action"></div>

Not a single line of your JS runs before these checks, in this order:

| # | Check | If it fails |
|---|---|---|
| 1 | `Content-Length` up to 1 MiB (JSON) | 413 |
| 2 | CSRF: `x-oxact-action: 1` header and same origin (`Sec-Fetch-Site: same-origin` or, without it, `Origin` matching `Host`) | 403 `csrf` |
| 3 | The action exists | 404 `not_found` |
| 4 | Session: the `rr_session` cookie is read and its signature verified. A missing, tampered or expired cookie counts as "no session" | — |
| 5 | The action's policy | 401 `unauthenticated` (no session) or 403 `forbidden` (missing role) |
| 6 | Rate limit per IP and per action | 429 `rate_limited` |
| 7 | Only now is the body read: up to 1 MiB of JSON, or the action's `upload` for multipart | 413 `payload_too_large` |
| 8 | Input against the JSON Schema (with files, only the text fields) | 422 `validation`, with `issues` |

Up to step 6, not a single byte of the body has been read. Two format checks sit between them: a `content-type` other than `application/json` (or `multipart/form-data` on an action with `upload`) returns 415, and a body that isn't JSON with `input` returns 400. The client stub always sends the right format. Files and forms without JavaScript are in [Forms](actions#formularios).

After that, JS runs. An `ActionError` thrown in the handler becomes a 400 with code `action`; a validation error from Zod itself (a `.refine`, for example) becomes a 422.

:::aviso Rate limit behind a proxy
The IP used is the TCP connection's. `X-Forwarded-For` isn't read yet: behind a reverse proxy, all clients share the same limit.
:::

The 413 comes as JSON, with code `payload_too_large`: in the browser it arrives as an `ActionError` with that code.

## Updating the screen afterwards

When the action succeeds, the client reloads the current route's data (the loader runs again). You don't need to do anything for the page to show what changed.

For cached pages and fragments, invalidate explicitly:

```ts
import { revalidatePath, revalidateTag } from "@oxact/server/cache";

revalidateTag("tarefas");    // ISR pages, <Cached> and data cache with this tag
revalidatePath("/tarefas");  // ISR pages for this path, with any query
```

Details in [Cache and ISR](cache#invalidation).

## A hook for forms

In an app with several forms, it pays to gather "submitting…" and the errors into a hook. This is the pattern from the inventory example:

```ts app/_lib/use-acao.ts
import { isActionError } from "@oxact/client";
import { useCallback, useState } from "react";

interface Estado {
  pendente: boolean;
  erro: string | null;
  /** Message per field: "titulo" → "too short". */
  campos: Record<string, string>;
}

export function useAcao<I, R>(acao: (input: I) => Promise<R>) {
  const [estado, setEstado] = useState<Estado>({ pendente: false, erro: null, campos: {} });

  const executar = useCallback(
    async (input: I): Promise<R | undefined> => {
      setEstado({ pendente: true, erro: null, campos: {} });
      try {
        const resultado = await acao(input);
        setEstado({ pendente: false, erro: null, campos: {} });
        return resultado;
      } catch (erro) {
        if (!isActionError(erro)) {
          setEstado({ pendente: false, erro: "Unexpected error. Please try again.", campos: {} });
          return undefined;
        }
        const campos = Object.fromEntries(erro.issues.map((i) => [i.path.replace(/^\//, ""), i.message]));
        const mensagens: Record<string, string> = {
          unauthenticated: "Sign in to continue.",
          validation: "Check the highlighted fields.",
          rate_limited: "Too many attempts. Please wait a moment.",
        };
        setEstado({ pendente: false, erro: mensagens[erro.code] ?? erro.message, campos });
        return undefined;
      }
    },
    [acao],
  );

  return { ...estado, executar };
}
```

In the component:

```tsx
const criar = useAcao(criarTarefa);

<button disabled={criar.pendente} onClick={() => criar.executar({ titulo })}>
  {criar.pendente ? "Creating…" : "Create"}
</button>
{criar.campos.titulo ? <span className="erro">{criar.campos.titulo}</span> : null}
{criar.erro ? <p role="alert">{criar.erro}</p> : null}
```

## Forms {#formularios}

This part wires a `<form>` to an action in a way that works with and without JavaScript, shows errors with `useActionState`, receives files and runs searches with `<Form>`.

### A form that works without JavaScript

Pass the action straight to the form's `action`:

:::abas
```ts app/notes/actions.ts
"use server";

import { redirect } from "@oxact/client";
import { action } from "@oxact/server/actions";
import { z } from "zod";

export const leaveNote = action(
  { input: z.object({ text: z.string().trim().min(3).max(80) }), policy: "public" },
  async ({ text }) => {
    // ... store the note
    redirect(`/notes?new=${encodeURIComponent(text)}`);
  },
);
```
```tsx app/notes/page.tsx
import { useActionState } from "react";
import { leaveNote } from "./actions";

export default function Notes() {
  const [state, submit, pending] = useActionState(leaveNote, null);
  return (
    <form action={submit}>
      <input name="text" />
      <button disabled={pending}>Send</button>
      {state && !state.ok ? <p role="alert">{state.error.issues?.[0]?.message ?? state.error.message}</p> : null}
    </form>
  );
}
```
:::

The same form has two paths:

- **With JavaScript**, React intercepts the submit and calls the action the usual way (`POST /_oxact/action/<id>`, JSON or multipart). The page does not reload.
- **Without JavaScript** (JS disabled, a script that has not loaded yet, a bad connection), the browser posts the form to the page's own URL. The SSR rendered `method="post"`, `action=""` and a hidden `$ACTION_ID_<id>` field.

Rust handles the no-JS post with the same rules as the JSON path:

| # | Check | If it fails |
|---|---|---|
| 1 | Same origin (`Sec-Fetch-Site`, or `Origin` equal to `Host`). Without JS the `x-oxact-action` header cannot be sent | 403 |
| 2 | The action id: only the first field is read (up to 512 bytes) | no id (or Flight's `$ACTION_REF_`): `405`, no JS; a page only accepts POSTs from actions |
| 3 | The action exists, session, policy and rate limit | 404, 401/403, 429 |
| 4 | Body limit (1 MiB, or the action's `upload`) and the JSON Schema of the fields | 413, or the page again with the error |

Success: **303** to the same page (same query) or to the target of the action's `redirect()`, with `Set-Cookie` if the session changed. That is the POST/redirect/GET pattern: reloading the page does not resubmit the form.

Validation failed: the page renders again, with the action state in `useActionState`. It is the same value the hook gets with JavaScript, so the same JSX shows the error in both cases. That response never comes from or goes to the cache.

:::nota No Flight
Next uses React's Flight format (`decodeAction`/`decodeFormState`) for this. Oxact does not: the format is its own, validated in Rust before any JS (see `docs/adr/0014-react-server-components.md`).
:::

### `useActionState`

With `useActionState(action, null)`, the action **returns** a state instead of throwing:

```ts
type ActionState<R> =
  | { ok: true; data: R }
  | { ok: false; error: { code: string; message: string; issues?: { path: string; message: string }[] } };
```

- `issues` has one item per field, with the path as a JSON Pointer (`/text`).
- Calling the action directly (`await leaveNote({ text })`) still returns the value or throws an `ActionError`, as in [Server actions](actions).
- `redirect()` inside the action navigates on the client (with JS) or becomes the 303 (without JS).
- Without `useActionState` (`<form action={leaveNote}>`) the form works the same, but without JS a validation error only comes back as the page again, without the message.

The `issues` messages come from the validation in Rust (the JSON Schema generated from Zod), in English. For your own wording, validate again in the handler and throw an `ActionError` with your `issues`.

### File uploads

Declare `upload` on the action and use `z.file()` in the schema:

```ts app/profile/actions.ts
"use server";

import { action } from "@oxact/server/actions";
import { z } from "zod";

export const changePhoto = action(
  {
    input: z.object({ caption: z.string().max(60), photo: z.file() }),
    policy: "authenticated",
    upload: { maxBytes: 2 * 1024 * 1024, maxFiles: 1, types: ["image/png", "image/jpeg", "image/webp"] },
  },
  async ({ caption, photo }, { session }) => {
    const bytes = await photo.bytes();   // read now, from disk
    // ... store it in your storage
    return { name: photo.name, type: photo.type, size: photo.size };
  },
);
```

```tsx
<form action={changePhoto}>
  <input name="caption" />
  <input type="file" name="photo" accept="image/*" />
  <button>Send</button>
</form>
```

With a file in the `FormData`, the client sends `multipart/form-data` (without one, it stays JSON). Without JS, the form is already rendered with `enctype="multipart/form-data"`.

| Option | Default | What it does |
|---|---|---|
| `maxBytes` | 10 MiB | Bytes of all files together |
| `maxFiles` | 10 | Number of files |
| `types` | any | Accepted types: `"image/png"`, `"image/*"`, `"application/pdf"`… |

Before any JS:

- **The gate comes before the body.** CSRF, session, policy and rate limit run without reading a single byte of the body. A `Content-Length` over the limit is a 413 right away.
- **The type comes from the bytes**, not from the header the browser sent. A PDF renamed to `.png` is refused (422, `issues` at `/photo`). The `File.type` the action receives is the detected one. SVG only passes if `image/svg+xml` is listed: `image/*` does not include it.
- **Files go to disk**, in a temporary folder of the request (mode 0700), deleted when the action finishes. JS gets a real `File` (`instanceof File`, `z.file().max()` and `.mime()` work), but the bytes are only read when you call `bytes()`, `text()`, `arrayBuffer()` or `stream()`.
- **The schema validates the text fields** in Rust; file fields are checked by the limits above and by Zod in JS.

:::aviso Read the file inside the action
Once the action responds, the temporary file is gone. Keeping the `File` to read later (in an `after()`, for example) fails.
:::

An action without `upload` refuses `multipart/form-data` (415).

### `<Form>`: searches and filters

For forms that only change the URL (search, filters, pagination), use `<Form>`:

```tsx app/products/page.tsx
import { Form, useSearchParams } from "@oxact/client";

export default function Products() {
  const query = useSearchParams().get("q") ?? "";
  return (
    <Form action="/products">
      <input name="q" defaultValue={query} />
      <button>Search</button>
    </Form>
  );
}
```

- Without JS, it is a plain `<form method="get">`.
- With JS, the submit becomes a client-side navigation (no reload), with the fields in the query, like `next/form`.
- The target route is fetched ahead, when the form shows up on screen (`prefetch={false}` turns it off). `replace` replaces the history entry.
- With a server action as `action`, `<Form>` is just a `<form>`.

## Calling an action on the server

An action can also be called directly from other server code (another action, for example). In that case the input is validated by Zod, but there are no Rust checks and the session is empty (`user` is `null`).
