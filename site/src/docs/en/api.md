---
titulo: API
descricao: Everything the @oxact packages export, with the signature and a short example for each item.
---

This page lists what each package exports, with a condensed signature and a one-line example. For full usage, follow the links to the guides.

| Import from | Runs on | Purpose |
|---|---|---|
| `@oxact/client` | server and browser | components, hooks, `notFound`, `redirect`, page types |
| `@oxact/server/actions` | server | `action()`, session, passwords |
| `@oxact/server/cache` | server | data cache and ISR invalidation |
| `@oxact/server/db` | server | database |
| `@oxact/server/drizzle` | server | Drizzle ORM on top of `db` |
| `@oxact/server/kysely` | server | Kysely on top of `db` |
| `@oxact/vite` | build | Vite plugin |

The `@oxact/server/*` modules only work on the server: import them in `page.server.ts`, in `"use server"` files or in folders that only those files import. In the browser, `cache` and `db` throw `… só funciona no servidor` ("only works on the server").

## `@oxact/client`

### `Link`

```ts
function Link(props: LinkProps): JSX.Element
```

An `<a>` with client-side navigation, without reloading the page. It accepts every `<a>` attribute, plus:

| Prop | Type | Default | Purpose |
|---|---|---|---|
| `href` | `string` | — | Destination. Links to another origin become regular navigation. |
| `replace` | `boolean` | `false` | Replaces the history entry instead of pushing a new one. |
| `prefetch` | `boolean` | `true` | Loads the route's modules on hover or focus. |

Clicks with Ctrl, Cmd, Shift, Alt, the middle button, a `target` other than `_self`, or `download` keep the browser's normal behavior.

```tsx
<Link href="/tarefas/42">Open</Link>
```

### `useRouter`

```ts
function useRouter(): RouterApi
// RouterApi: { push(href), replace(href), back(), prefetch(href), refresh() }
```

`refresh()` fetches the current route's data again. On the server, every method is a no-op.

```ts
const router = useRouter(); router.push("/entrar");
```

### `usePathname`

```ts
function usePathname(): string
```

```ts
const ativo = usePathname() === "/tarefas";
```

### `useParams`

```ts
function useParams<T extends Params = Params>(): T
// Params = Record<string, string | string[]>
```

```ts
const { id } = useParams<{ id: string }>();
```

### `useSearchParams`

```ts
function useSearchParams(): URLSearchParams
```

```ts
const pagina = Number(useSearchParams().get("pagina") ?? 1);
```

### `useSession`

```ts
function useSession(): SessionView | null
// SessionView = { user: string; data: Record<string, unknown> }
```

The session, already verified by the server. It updates on its own after an action that calls `signIn` or `signOut`. See [Session and sign-in](sessao).

```ts
const session = useSession(); const nome = session?.user ?? "visitor";
```

### `useNonce`

```ts
function useNonce(): string | undefined
```

The Content-Security-Policy nonce for this response, for the app's inline scripts: `<script nonce={useNonce()}>`. `undefined` with the CSP off and in `npm run dev`. See [Security](seguranca#content-security-policy-with-a-nonce).

### `notFound`

```ts
function notFound(): never
```

Stops rendering and shows `app/not-found.tsx` with status `404`. Works in the component and in the `loader`.

```ts
if (!tarefa) notFound();
```

### `redirect`

```ts
function redirect(url: string, status?: 301 | 302 | 303 | 307 | 308): never  // default: 307
```

On the server it responds with the status and `Location`; during client navigation it does a `replace`. Works in the component and in the `loader`.

```ts
if (!session) redirect("/entrar");
```

### `forbidden` and `unauthorized`

```ts
function forbidden(): never     // 403 with app/forbidden.tsx
function unauthorized(): never  // 401 with app/unauthorized.tsx
```

Like `notFound`: they work in the component, in the `loader` and in route
handlers.

```ts
if (!session) unauthorized();
if (!session.data.roles?.includes("admin")) forbidden();
```

### `Cached`

```ts
function Cached(props: CachedProps): JSX.Element
// CachedProps = { id: string; ttl?: number; tags?: string[]; children: ReactNode }
```

Stores the HTML of one part of the page in the server cache. `ttl` in seconds, default `60`. Inside it, don't use `useSession`, `useId` or async data. See [Cache and ISR](cache).

```tsx
<Cached id={`produto:${id}`} ttl={300} tags={["produtos"]}><Ficha /></Cached>
```

### `ActionError` and `isActionError`

```ts
class ActionError extends Error {
  constructor(message: string, options?: { code?: ActionErrorCode; issues?: ActionIssue[] });
  readonly code: ActionErrorCode;   // default: "action"
  readonly issues: ActionIssue[];   // default: []
}
function isActionError(error: unknown): error is ActionError
```

In the browser, it's the error an action call rejects with. The codes:

| `code` | Status | When |
|---|---|---|
| `validation` | 422 | The input didn't pass the schema; see `issues`. |
| `unauthenticated` | 401 | The policy requires sign-in. |
| `forbidden` | 403 | The required role is missing. |
| `csrf` | 403 | A request from another origin or without the action header. |
| `not_found` | 404 | The action doesn't exist (for example, after a deploy). |
| `rate_limited` | 429 | Went over the `rateLimit`. |
| `bad_request` | 400 / 415 | Invalid body or `Content-Type`. |
| `action` | 400 | The action threw an `ActionError` with a message for the user. |
| `internal` | 500 | Unexpected error; the details stay in the log. |

Without a connection, the call rejects with `internal` and the message `sem conexão com o servidor` ("no connection to the server"). A body over 1 MiB gets a `413` with no JSON, and the call rejects with `internal` and `resposta inválida (413)` ("invalid response").

```ts
try { await criar(dados) } catch (e) { if (isActionError(e) && e.code === "validation") mostrar(e.issues) }
```

### `Image`, `Script`, `googleFont` and `localFont`

In subpaths, so they stay out of the JS of apps that don't use them:

| Import | What it is |
|---|---|
| `import { Image, getImageProps } from "@oxact/client/image"` | Optimized image. See [Images](imagens). |
| `import { Script } from "@oxact/client/script"` | Third-party script with a `strategy`. See [Only what's needed](so-o-necessario#third-party-scripts). |
| `import { googleFont, localFont } from "@oxact/client/font"` | Fonts from your own domain. See [Fonts](fontes). |

### Types

| Type | Shape | Use |
|---|---|---|
| `PageProps<Data>` | `{ params: Params; searchParams: URLSearchParams; data: Data }` | Props of `page.tsx`. |
| `LayoutProps` | `{ params: Params; children: ReactNode }` | Props of `layout.tsx`. |
| `ErrorProps` | `{ error: Error; reset: () => void }` | Props of `error.tsx`. |
| `LoaderArgs` | `{ params; searchParams: URLSearchParams; url: URL; session }` | The `loader`'s argument. `session` is `{ user, data }` or `null`. |
| `PageCache` | `{ revalidate: number; tags?: string[]; query?: string[] }` | `export const cache` in `page.server.ts` (ISR). `query`: parameters that are part of the key. |
| `Metadata` | `{ title?, description?, openGraph?, twitter?, alternates?, robots?, icons?, ... }` | `export const metadata` in `layout.tsx`, `page.tsx` and `page.server.ts`. See [metadata](metadata). |
| `MetadataArgs` | `{ params; searchParams; data? }` | Argument of `generateMetadata`. |
| `Viewport` | `{ width?; initialScale?; themeColor?; colorScheme?; ... }` | `export const viewport`. |
| `RoutePolicy` | `{ type: "public" }`, `{ type: "authenticated"; redirect? }` or `{ type: "roles"; roles; redirect? }` | `export const policy` in layouts, `page.server.ts` and `route.ts`. |
| `RouteHandlerContext` | `{ params: Promise<Params> }` | Second argument of a route handler. |
| `SessionView` | `{ user: string; data: Record<string, unknown> }` | Return value of `useSession`. |
| `LinkProps` | `<a>` attributes + `href`, `replace`, `prefetch` | Props of `Link`. |
| `CachedProps` | `{ id; ttl?; tags?; children }` | Props of `Cached`. |
| `ActionIssue` | `{ path: string; message: string }` | One validation error; `path` is a JSON Pointer (`/titulo`). |

```tsx
export default function Tarefa({ params, data }: PageProps<Data>) { … }
```

### What `page.server.ts` exports

These aren't package functions, but conventions the framework reads:

| Export | Type | Purpose |
|---|---|---|
| `loader` | `(args: LoaderArgs) => unknown` | The page's data, run on the server. The result arrives in `data`, normalized to JSON. |
| `cache` | `PageCache` | Turns on ISR for the page. |
| `hydrate` | `boolean` | `false`: the page ships with HTML and CSS only, no JS. `true`: hydrates even when the build sees no interaction. Without the export, the build's detection decides. |
| `policy` | `RoutePolicy` | Who can see the page, checked in Rust. |
| `metadata` / `generateMetadata` | `Metadata` / `(args, parent) => Metadata` | The page's metadata, with the loader data in `args.data`. |

```ts app/tarefas/page.server.ts
export const cache: PageCache = { revalidate: 30, tags: ["tarefas"] };
```

## `@oxact/server/headers`

### `headers`

```ts
function headers(): Promise<ReadonlyHeaders> & ReadonlyHeaders
```

Request headers, without the session cookie and the transport ones. In the
loader, in `generateMetadata`, in route handlers, in the proxy and while
rendering during SSR. Keeps the page out of ISR.

```ts
const language = (await headers()).get("accept-language");
```

### `cookies`

```ts
function cookies(): Promise<RequestCookies> & RequestCookies
```

`get(name)`, `getAll()`, `has(name)`; in route handlers and in the proxy, also
`set(name, value, options)` and `delete(name)`. Options: `path`, `domain`,
`maxAge`, `expires`, `httpOnly` (default `true`), `secure`, `sameSite`
(default `lax`), `partitioned`, `priority`.

```ts
(await cookies()).set("theme", "dark", { maxAge: 60 * 60 * 24 * 365 });
```

### `connection`

```ts
function connection(): Promise<void>
```

Marks the page as depending on the request (out of ISR), without reading
anything.

## `@oxact/server/proxy`

### `ProxyResponse`

```ts
class ProxyResponse extends Response {
  static next(init?: { headers?: HeadersInit; request?: { headers?: HeadersInit } }): ProxyResponse
  static rewrite(destination: string | URL, init?): ProxyResponse
  static redirect(url: string | URL, status?: number): ProxyResponse   // default: 307
  static json(data: unknown, init?: ResponseInit): ProxyResponse
  readonly cookies: ResponseCookies  // set, delete, get, getAll
}
```

What `app/proxy.ts` returns. See [proxy](proxy). Types: `ProxyRequest`
(`Request` with `nextUrl` and `cookies`) and `ProxyConfig` (`{ matcher }`).

## `@oxact/server/actions`

### `action`

```ts
function action<S, R>(
  options: { input: S; policy: Policy; rateLimit?: RateLimit },
  handler: (input: Saída<S>, ctx: { session: ActionSession }) => R | Promise<R>,
): (input: Entrada<S>) => Promise<R>
```

Defines a server action. Use it only in files with `"use server"`, and every export of those files must be created with `action()`. (`Saída<S>` and `Entrada<S>` stand for the schema's output and input types.)

| Option | Type | Default | Purpose |
|---|---|---|---|
| `input` | Zod 4 schema (or a Standard Schema with `toJSONSchema()`) | required | Validates the input, in Rust (JSON Schema) and then in JS. |
| `policy` | `"public"`, `"authenticated"` or `{ roles: string[] }` | required | Who can call it. Roles come from `session.data.roles`. |
| `rateLimit` | `{ max: number; perSeconds: number }` | 60 per 60 s | Limit per IP and per action. |

The action's return value is normalized to JSON. In the browser, the imported action becomes a function that does the `POST`; it accepts the input directly or a `FormData` (in `<form action>` and `useActionState`).

```ts
export const criar = action({ input: z.object({ titulo: z.string() }), policy: "authenticated" }, async ({ titulo }, { session }) => ({ titulo, autor: session.user }));
```

Called directly on the server (one action calling another), the function validates the input and runs without a session.

### `ActionSession`

```ts
interface ActionSession {
  readonly user: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  signIn(user: string, data?: Record<string, unknown>): void;
  signOut(): void;
}
```

`signIn` and `signOut` take effect when the action finishes without an error: Rust writes or deletes the cookie. The data must fit in the cookie (about 3.8 KB) and is readable by the user.

```ts
session.signIn(usuario.email, { nome: usuario.nome, roles: ["admin"] });
```

### `ActionError`

The same as in `@oxact/client`. In an action, throw it to send a message back to the user (code `action`, status `400`). Any other error becomes `internal`, with no message.

```ts
if (saldo < valor) throw new ActionError("insufficient balance");
```

### `hashPassword` and `verifyPassword`

```ts
function hashPassword(password: string): Promise<string>
function verifyPassword(password: string, hash: string): Promise<boolean>
```

Argon2id in Rust, off the event loop.

```ts
const ok = await verifyPassword(senha, usuario.hash);
```

### Types

`Policy`, `RateLimit`, `ActionSession`, `ActionContext` (`{ session }`), `ActionOptions<S>` and `ActionReply`.

## `@oxact/server/cache`

In-memory cache, shared by every isolate in the process and, with Redis or disk configured, across replicas or restarts. Values go through JSON. See [Cache and ISR](cache).

### `cache.get`

```ts
cache.get<T>(key: string): T | undefined
```

```ts
const recados = cache.get<string[]>("mural") ?? [];
```

### `cache.set`

```ts
cache.set(key: string, value: unknown, options?: { ttl?: number; tags?: string[] }): void  // default ttl: 60 s
```

```ts
cache.set("mural", recados, { ttl: 3600, tags: ["mural"] });
```

### `cache.delete`

```ts
cache.delete(key: string): void
```

```ts
cache.delete("mural");
```

### `cache.lookup`

```ts
cache.lookup<T>(key: string): Promise<T | undefined>
```

Like `cache.get`, but on a memory miss it checks the shared store (Redis or disk) and refills memory. Without a store, it answers the same as `get`.

```ts
const recados = (await cache.lookup<string[]>("mural")) ?? [];
```

### `cache.wrap`

```ts
cache.wrap<T>(key: string, compute: () => T | Promise<T>, options?: CacheOptions): Promise<T>
```

Returns from the cache (memory, then the shared store), or computes, stores and returns. Simultaneous calls with the same key in the same isolate wait on the same computation.

```ts
const cotacao = await cache.wrap("cotacao:usd", buscarCotacao, { ttl: 60, tags: ["cotacao"] });
```

### `revalidateTag`

```ts
function revalidateTag(...tags: string[]): void
```

Invalidates the data, the `<Cached>` fragments and the ISR pages with these tags.

```ts
revalidateTag("tarefas");
```

### `revalidatePath`

```ts
function revalidatePath(...paths: string[]): void
```

Invalidates the ISR pages for these paths, with any query.

```ts
revalidatePath("/tarefas", "/");
```

### Types

`CacheOptions` (`{ ttl?: number; tags?: string[] }`).

## `@oxact/server/after`

### `after`

```ts
function after(task: (() => unknown) | PromiseLike<unknown>): void
```

Runs `task` after the response has been sent (in actions and the proxy, as soon as the JS has answered). Works in the page, the loader, `generateMetadata`, actions, route handlers and the proxy; outside a request, it throws. Each batch gets 10 s; errors go to the log and the span. See [Observability](observabilidade#after).

```ts
after(() => recordVisit(params.id));
```

## `@oxact/server/db`

Database configured by `DATABASE_URL`. Pool, TLS and credentials live in Rust. See [Data and database](dados).

Parameters accept JSON values. `Date` becomes ISO 8601 text, `undefined` becomes `null`, `bigint` becomes text and `Uint8Array` becomes base64. Placeholders are `$1, $2…` in Postgres and `?` in SQLite and MySQL.

### `db.sql`

```ts
db.sql<T = Row>`…${valor}…`: Promise<T[]>
```

Each `${valor}` becomes a parameter, never SQL. The right placeholder for the database is picked automatically.

```ts
const tarefas = await db.sql`select * from tarefas where autor = ${session.user}`;
```

### `db.query`

```ts
db.query<T = Row>(sql: string, params?: readonly unknown[]): Promise<T[]>
```

```ts
const [tarefa] = await db.query("select * from tarefas where id = ?", [id]);
```

### `db.values`

```ts
db.values(sql: string, params?: readonly unknown[]): Promise<unknown[][]>
```

Rows as arrays, in column order.

```ts
const linhas = await db.values("select id, titulo from tarefas");
```

### `db.execute`

```ts
db.execute(sql: string, params?: readonly unknown[]): Promise<{ rowsAffected: number; lastInsertId: number | null }>
```

For `INSERT`, `UPDATE`, `DELETE` and DDL.

```ts
const { rowsAffected } = await db.execute("delete from tarefas where id = ?", [id]);
```

### `db.transaction`

```ts
db.transaction<T>(fn: () => T | Promise<T>): Promise<T>
```

Everything inside `fn`, Drizzle queries included, uses the same connection. It commits if `fn` finishes and rolls back if it throws. A transaction inside another reuses the outer one.

```ts
await db.transaction(async () => { await db.execute(debitar, [a]); await db.execute(creditar, [b]); });
```

### `db.dialect`

```ts
db.dialect(): "postgresql" | "sqlite" | "mysql"
```

Throws `banco não configurado: defina DATABASE_URL` ("database not configured") when there is no database.

```ts
const pg = db.dialect() === "postgresql";
```

### `raw`

```ts
function raw(sql: string, params?: readonly unknown[], mode?: "rows" | "execute"): Promise<RawResult>
// RawResult = { columns: string[]; rows: unknown[][]; rowsAffected: number; lastInsertId: number | null }
```

The low-level call the others use. It respects the current transaction.

```ts
const { columns, rows } = await raw("select * from tarefas");
```

### Types

`Dialect`, `Row` (`Record<string, unknown>`) and `RawResult`.

## `@oxact/server/drizzle`

### `drizzleProxy`

```ts
function drizzleProxy(): (sql: string, params: unknown[], method: "run" | "all" | "values" | "get" | "execute") => Promise<{ rows: unknown }>
```

The callback for Drizzle's proxy drivers: `drizzle-orm/sqlite-proxy`, `pg-proxy` or `mysql-proxy`.

```ts
export const orm = drizzle(drizzleProxy(), { schema });
```

Drizzle transactions (`orm.transaction`) don't work this way: the proxy rejects `BEGIN`, `COMMIT` and `ROLLBACK`. Use `db.transaction(async () => { … })` with the `orm` queries inside.

## `@oxact/server/kysely`

### `OxactDialect`

```ts
class OxactDialect implements Dialect {
  constructor(options?: { dialect?: "postgresql" | "sqlite" | "mysql" });
}
```

A Kysely dialect on top of `db`. Pass `dialect` when you create Kysely at module level: at build time, the module is evaluated without a database. Without the option, the dialect comes from `DATABASE_URL`. Kysely transactions work; `streamQuery` isn't supported.

```ts
export const kysely = new Kysely<DB>({ dialect: new OxactDialect({ dialect: "postgresql" }) });
```

Type: `OxactDialectOptions`.

## `@oxact/vite`

### `oxact`

```ts
function oxact(options?: {
  appDir?: string;                 // default: "app"
  images?: ImageOptions;           // remotePatterns, sizes, formats, qualities…
  inlineCss?: number | false;      // inline CSS cap in brotli bytes (default 14 KB)
  autoHydrate?: boolean;           // pages without interaction ship no JS (default: on)
  speculation?: "prefetch" | "prerender" | false; // default: "prefetch"
  budgets?: BudgetOptions;         // js, css, fonts, images, strict
  rsc?: boolean;                   // React Server Components (default: rsc from oxact.config)
}): PluginOption[]
```

The plugin that reads the routes from `app/`, splits out the `"use server"` modules and generates the client and server entries. It goes together with the React plugin:

```ts vite.config.ts
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [react(), oxact()] });
```

Type: `OxactOptions`.

### `defineConfig`

```ts
function defineConfig(config: OxactConfig): OxactConfig
```

Types for [`oxact.config.ts`](configuracao#oxact-config-ts). Not Vite's
`defineConfig`: this one goes in `oxact.config.ts`.

## Internal use

These exports exist for the code the plugin generates. Don't import them in your app; they may change without notice:

- `@oxact/client/start` (`startClient`) and `@oxact/client/actions` (`createServerReference`);
- `@oxact/server` (`createServerApp`; `defineServer`, a low-level API that renders any React tree per request);
- `registerActions`, `actionsManifest` and `runAction` from `@oxact/server/actions`;
- `@oxact/router`, the base of `@oxact/client`. Import from `@oxact/client` instead.
