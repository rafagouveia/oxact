---
titulo: Security
descricao: What the framework guarantees without you writing any code, and what to check before going to production.
---

This page separates two things: what Oxact already does for you (in Rust, before your JavaScript runs) and what remains the app's responsibility. At the end there is a production checklist.

## What the framework guarantees

### Checks before the action

Every call to a server action goes through these checks in Rust. The action's code only runs if all of them pass:

| Order | Check | On failure |
|---|---|---|
| 1 | Body up to 1 MiB | `413`, code `payload_too_large` |
| 2 | CSRF: `x-oxact-action: 1` header and same origin (`Sec-Fetch-Site: same-origin` or, without it, `Origin` equal to `Host`) | `403`, code `csrf` |
| 3 | `Content-Type: application/json` | `415`, code `bad_request` |
| 4 | The action exists | `404`, code `not_found` |
| 5 | Session and the action's policy | `401` `unauthenticated` or `403` `forbidden` |
| 6 | Rate limit per IP and per action (behind a proxy, see [Client IP](#client-ip-behind-a-proxy)) | `429`, code `rate_limited` |
| 7 | Body is JSON with `input` | `400`, code `bad_request` |
| 8 | `input` against the JSON Schema generated from your Zod schema | `422`, code `validation`, with `issues` |

The JSON Schema is generated with `additionalProperties: false`: fields the schema doesn't declare are rejected. After that, your schema still runs in JS, to apply transforms and default values.

Every action declares a `policy`. There is no action without a policy: `action()` throws `toda action precisa declarar uma policy` ("every action must declare a policy").

```ts app/admin/actions.ts
"use server";
import { action } from "@oxact/server/actions";
import { z } from "zod";

export const apagarUsuario = action(
  {
    input: z.object({ id: z.number().int().positive() }),
    policy: { roles: ["admin"] },
    rateLimit: { max: 5, perSeconds: 60 },
  },
  async ({ id }) => {
    // only reached by users with "admin" in session.data.roles
  },
);
```

See the full path of a call in [Server actions](actions).

### Signed session

- The `rr_session` cookie is signed with HMAC-SHA256 using a key derived from `OXACT_SECRET`. A tampered cookie counts as "no session".
- It goes out with `HttpOnly` (the page's JS can't read it), `SameSite=Lax`, `Path=/` and, in production, `Secure`.
- It expires in 7 days.
- Only Rust writes the cookie, when an action calls `session.signIn()` or `session.signOut()`.
- Pages rendered for requests with a session go out with `Cache-Control: private, no-cache` and never enter the page cache (ISR).

:::aviso Signed, not encrypted
The user can read the session's contents (it's base64). They can't change them. Don't store secrets, API tokens or sensitive data in `session.data`.
:::

### Passwords

`hashPassword` and `verifyPassword` (from `@oxact/server/actions`) use Argon2id in Rust, off the isolate's event loop. The comparison is constant-time.

```ts
import { hashPassword, verifyPassword } from "@oxact/server/actions";

const hash = await hashPassword(senha);
const ok = await verifyPassword(senha, hash);
```

### Server network access by allowlist

Server-side `fetch` can only reach the hosts in `OXACT_ALLOW_NET`. By default the list is empty: no `fetch` goes out. This limits what a compromised dependency or a user-supplied URL can reach (for example, your cloud's internal network).

### JavaScript isolation

- Server code runs in a V8 without Node APIs: no `fs`, `net`, `child_process`, `process` or `require`. Deno's internal APIs are hidden too.
- Whatever JS reaches outside V8 goes through Rust operations: database (`db`), cache, `fetch` with allowlist, Web Crypto and passwords.
- Each isolate has a memory limit (512 MiB), a synchronous JS limit (5 s) and a per-render time limit (30 s). An isolate that exceeds a limit is interrupted and recreated; the process stays up.
- A `"use server"` module becomes a stub in the browser: the action's code and whatever it imports (database, keys) never end up in the client bundle. The same goes for `page.server.ts`.

### Route policies in Rust

`export const policy` in a layout, `page.server.ts` or `route.ts` is checked in
Rust before any JS of the route: `401` without a session (or a redirect),
`403` without the role. It applies on load, on client-side navigation and to
route handlers. See [routes](rotas#who-can-see-it-policy).

### Route handlers

Before `route.ts` runs, Rust checks the method (`405`), the body size (1 MiB by
default, `413`), the rate limit per IP (`429`) and, with
`export const csrf = true`, the same origin (`403`). See
[route handlers](route-handlers#what-rust-checks-first).

### Headers by allowlist

A page can only set these response headers: `cache-control`, `content-language`, `link`, `location`, `vary` and `x-robots-tag`. Values with line breaks are rejected. Route handlers and the proxy choose their response headers, except the transport ones (`content-length`, `transfer-encoding`, `connection`...). Security headers aren't on the list, on purpose: they are configured on the server, and a `page.server.ts` can't turn off the CSP for a route.

### Cookies built by Rust

Cookies set by the app (`cookies().set()` or `Set-Cookie` in a route handler
or in the proxy) are built by Rust: `HttpOnly` and `SameSite=Lax` by default,
`Secure` like the session cookies, name, value and attributes validated (no
attribute injection), and `rr_session` refused. The session cookie doesn't show
up in `headers()` or `cookies()` either, and the proxy can't swap it.

### Security headers

Every response goes out with these headers, including route handlers, the proxy and the `401`/`403`/`405`/`413`/`429` answered by Rust:

| Header | Value | How to change |
|---|---|---|
| `X-Content-Type-Options` | `nosniff` | — |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | — |
| `X-Frame-Options` | `SAMEORIGIN` | `--frame-options deny\|sameorigin\|off` |
| `Strict-Transport-Security` | not sent | `--hsts <seconds>` |
| `Content-Security-Policy` (pages) | with a nonce, see below | `--csp strict\|report-only\|off`, `--csp-policy` |

All of them can also come from the `server` section of [`oxact.config.ts`](configuracao#oxact-config-ts) (`csp`, `frameOptions`, `referrerPolicy`, `hsts`, `rateLimit`, `compression`); a flag or environment variable wins over the config.

Only turn on HSTS if the whole domain has HTTPS: the browser refuses HTTP for the length of `max-age`.

### Content-Security-Policy with a nonce

Each page goes out with a new nonce, generated in Rust and passed to React. React puts it on every script it generates: the client entry, the hydration script and the scripts that complete each Suspense boundary. The default policy:

```text
script-src 'self' 'nonce-…'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'
```

It blocks injected inline scripts (the usual path of an XSS) and scripts from other domains. Styles, images, fonts and `fetch` stay open. For an inline script of your own, use the nonce:

```tsx app/layout.tsx
import { useNonce } from "@oxact/client";

export function Theme() {
  return <script nonce={useNonce()} dangerouslySetInnerHTML={{ __html: "document.documentElement.dataset.theme = localStorage.theme ?? 'light'" }} />;
}
```

To allow a third-party script or lock the policy down further, pass your own; `{nonce}` becomes the response's nonce:

```bash
$ ./app --csp-policy "script-src 'self' 'nonce-{nonce}' https://plausible.io; img-src 'self' data:; object-src 'none'"
```

`--csp report-only` sends the same policy as `Content-Security-Policy-Report-Only`: the browser only warns in the console, which is good for testing before turning it on. In `npm run dev` the CSP is off, because Vite injects scripts for HMR.

:::nota Cached pages (ISR)
The stored HTML carries the nonce of the render that produced it, and cached responses repeat the CSP with that same nonce until the page is regenerated. Every visitor sees that nonce. Protection against injected scripts still holds, but the nonce doesn't change on each response. It's the same limitation as in Next, where using a nonce forces dynamic rendering.
:::

### Client IP behind a proxy

Rate limiting counts by IP. Without configuration, the IP is the TCP connection's. Behind a proxy or load balancer, every request comes from its IP and they would all share one quota. Tell the server which proxies to trust:

```bash
$ env OXACT_TRUSTED_PROXIES=10.0.0.0/8,127.0.0.1 ./app
```

The server reads `X-Forwarded-For` from right to left and stops at the first IP that isn't on the list: that's the client. Whatever comes before it may have been written by the client itself and is ignored. Connections that don't come from a listed proxy use the socket IP. Don't use `0.0.0.0/0`: anyone could pick their own IP.

### Rate limiting on every route

Each action's `rateLimit` always applies. To also limit pages and `/_oxact/data`, turn on the global per-IP limit:

```bash
$ ./app --rate-limit 300/60
```

That's 300 requests per minute per IP, counting pages, data and actions together. Static files don't count. Over the limit, pages answer `429` and actions answer with the code `rate_limited`.

### Errors without details

- Error on a page: the response is a `500` with the closest `error.tsx`; in production, `error.message` is generic and `error.digest` points to the stack trace, which only goes to the server log.
- Unexpected error in an action: the response is a `500` with `{ "code": "internal" }`. Only an `ActionError` you throw carries its message to the client.
- Runtime failure before the HTML goes out: `500` with the text `Internal Server Error`.

## What stays with the app

The framework doesn't do these for you:

- **Per-record authorization.** The policy says who can call the action. If task 42 belongs to user `ana`, check that in the action (`where autor = ${session.user}`).
- **Business rules on the input.** The schema validates shape. Limits that depend on the database (balance, stock) are your code.
- **User-supplied HTML.** React escapes text. `dangerouslySetInnerHTML` with user content is XSS.
- **Third-party scripts in the CSP.** The default policy only accepts scripts from your own site or with the nonce. Analytics and widgets have to go into `--csp-policy`.

## Production checklist

:::passos
### Set a strong `OXACT_SECRET`
Generate it with `openssl rand -base64 48`, keep it out of the repository and use the same value on every replica. Without it, the server generates a random key on every start and warns in the log: `OXACT_SECRET não definido: sessões não sobrevivem a um restart` ("not set: sessions don't survive a restart").

### Serve over HTTPS only
Put a TLS proxy in front and don't use `--insecure-cookies`. Turn on HSTS with `--hsts 31536000` (or in the proxy). See [Deploy](deploy).

### Tell the server which proxies to trust
Behind a proxy, set `OXACT_TRUSTED_PROXIES` to its IP or range. Without it, rate limiting counts all users as one.

### Pick the most restrictive policy that works
`"public"` only for what an anonymous visitor may do. Use `"authenticated"` or `{ roles: [...] }` everywhere else, and check the record's owner inside the action.

### Tune `rateLimit` on sensitive actions
Sign-in, sign-up, sending e-mail and any expensive action call for a lower limit than the default (60 per minute):

```ts
rateLimit: { max: 5, perSeconds: 60 }
```

### Validate input with strict schemas
Limit sizes (`.max()`), formats (`.email()`, `.uuid()`) and ranges. Rust rejects anything that doesn't match the schema before your code runs.

### Don't store secrets in the session
`session.data` is readable by the user. Store only identifiers and roles (`roles`), and fetch the rest from the database.

### Allow the minimum in `OXACT_ALLOW_NET`
List each host the server needs to reach. Avoid `*`.

### Use parameters in SQL
`db.sql` turns each `${value}` into a parameter. Never build SQL by concatenating user text into `db.query` or `db.execute`.
:::
