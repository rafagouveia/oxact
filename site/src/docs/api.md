---
titulo: API
descricao: Tudo o que os pacotes @oxact exportam, com a assinatura e um exemplo curto de cada item.
---

Esta página lista o que cada pacote exporta, com a assinatura resumida e um exemplo de uma linha. Para o uso completo, siga os links para os guias.

| Importe de | Onde roda | Para quê |
|---|---|---|
| `@oxact/client` | servidor e navegador | componentes, hooks, `notFound`, `redirect`, tipos de página |
| `@oxact/server/actions` | servidor | `action()`, sessão, senhas |
| `@oxact/server/cache` | servidor | cache de dados e invalidação do ISR |
| `@oxact/server/db` | servidor | banco de dados |
| `@oxact/server/drizzle` | servidor | Drizzle ORM sobre o `db` |
| `@oxact/server/kysely` | servidor | Kysely sobre o `db` |
| `@oxact/vite` | build | plugin do Vite |

Os módulos de `@oxact/server/*` só funcionam no servidor: importe-os em `page.server.ts`, em arquivos `"use server"` ou em pastas que só esses arquivos importam. No navegador, `cache` e `db` lançam `… só funciona no servidor`.

## `@oxact/client`

### `Link`

```ts
function Link(props: LinkProps): JSX.Element
```

`<a>` com navegação no cliente, sem recarregar a página. Aceita todos os atributos de `<a>`, mais:

| Prop | Tipo | Padrão | Para quê |
|---|---|---|---|
| `href` | `string` | — | Destino. Links para outra origem viram navegação normal. |
| `replace` | `boolean` | `false` | Substitui a entrada do histórico em vez de empilhar. |
| `prefetch` | `boolean` | `true` | Carrega os módulos da rota ao passar o mouse ou focar. |

Cliques com Ctrl, Cmd, Shift, Alt, botão do meio, `target` diferente de `_self` ou `download` seguem o comportamento normal do navegador.

```tsx
<Link href="/tarefas/42">Abrir</Link>
```

### `useRouter`

```ts
function useRouter(): RouterApi
// RouterApi: { push(href), replace(href), back(), prefetch(href), refresh() }
```

`refresh()` busca de novo os dados da rota atual. No servidor, todos os métodos não fazem nada.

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

Sessão já verificada pelo servidor. Atualiza sozinha depois de uma action com `signIn` ou `signOut`. Veja [Sessão e login](sessao).

```ts
const session = useSession(); const nome = session?.user ?? "visitante";
```

### `useNonce`

```ts
function useNonce(): string | undefined
```

Nonce da Content-Security-Policy desta resposta, para scripts inline do app: `<script nonce={useNonce()}>`. `undefined` com a CSP desligada e no `npm run dev`. Veja [Segurança](seguranca#content-security-policy-com-nonce).

### `notFound`

```ts
function notFound(): never
```

Interrompe a renderização e mostra `app/not-found.tsx` com status `404`. Funciona no componente e no `loader`.

```ts
if (!tarefa) notFound();
```

### `redirect`

```ts
function redirect(url: string, status?: 301 | 302 | 303 | 307 | 308): never  // padrão: 307
```

No servidor responde com o status e `Location`; na navegação do cliente faz um `replace`. Funciona no componente e no `loader`.

```ts
if (!session) redirect("/entrar");
```

### `forbidden` e `unauthorized`

```ts
function forbidden(): never     // 403 com app/forbidden.tsx
function unauthorized(): never  // 401 com app/unauthorized.tsx
```

Como o `notFound`: funcionam no componente, no `loader` e nos route handlers.

```ts
if (!session) unauthorized();
if (!session.data.roles?.includes("admin")) forbidden();
```

### `Cached`

```ts
function Cached(props: CachedProps): JSX.Element
// CachedProps = { id: string; ttl?: number; tags?: string[]; children: ReactNode }
```

Guarda o HTML de um trecho da página no cache do servidor. `ttl` em segundos, padrão `60`. Dentro dele não use `useSession`, `useId` nem dados assíncronos. Veja [Cache e ISR](cache).

```tsx
<Cached id={`produto:${id}`} ttl={300} tags={["produtos"]}><Ficha /></Cached>
```

### `ActionError` e `isActionError`

```ts
class ActionError extends Error {
  constructor(message: string, options?: { code?: ActionErrorCode; issues?: ActionIssue[] });
  readonly code: ActionErrorCode;   // padrão: "action"
  readonly issues: ActionIssue[];   // padrão: []
}
function isActionError(error: unknown): error is ActionError
```

No navegador, é o erro com que a chamada a uma action rejeita. Os códigos:

| `code` | Status | Quando |
|---|---|---|
| `validation` | 422 | O input não passou no schema; veja `issues`. |
| `unauthenticated` | 401 | A policy pede login. |
| `forbidden` | 403 | Falta o papel exigido. |
| `csrf` | 403 | Requisição de outra origem ou sem o header da action. |
| `not_found` | 404 | A action não existe (por exemplo, depois de um deploy). |
| `rate_limited` | 429 | Passou do `rateLimit`. |
| `bad_request` | 400 / 415 | Corpo ou `Content-Type` inválido. |
| `action` | 400 | A action lançou `ActionError` com uma mensagem para o usuário. |
| `internal` | 500 | Erro inesperado; os detalhes ficam no log. |

Sem conexão, a chamada rejeita com `internal` e a mensagem `sem conexão com o servidor`. Um corpo acima de 1 MiB recebe `413` sem JSON, e a chamada rejeita com `internal` e `resposta inválida (413)`.

```ts
try { await criar(dados) } catch (e) { if (isActionError(e) && e.code === "validation") mostrar(e.issues) }
```

### `Image`, `Script`, `googleFont` e `localFont`

Em subcaminhos, para não entrar no JS de quem não usa:

| Import | O que é |
|---|---|
| `import { Image, getImageProps } from "@oxact/client/image"` | Imagem otimizada. Veja [Imagens](imagens). |
| `import { Script } from "@oxact/client/script"` | Script de terceiro com `strategy`. Veja [Só o necessário](so-o-necessario#scripts-de-terceiros). |
| `import { googleFont, localFont } from "@oxact/client/font"` | Fontes do próprio domínio. Veja [Fontes](fontes). |

### Tipos

| Tipo | Forma | Uso |
|---|---|---|
| `PageProps<Data>` | `{ params: Params; searchParams: URLSearchParams; data: Data }` | Props de `page.tsx`. |
| `LayoutProps` | `{ params: Params; children: ReactNode }` | Props de `layout.tsx`. |
| `ErrorProps` | `{ error: Error; reset: () => void }` | Props de `error.tsx`. |
| `LoaderArgs` | `{ params; searchParams: URLSearchParams; url: URL; session }` | Argumento do `loader`. `session` é `{ user, data }` ou `null`. |
| `PageCache` | `{ revalidate: number; tags?: string[]; query?: string[] }` | `export const cache` do `page.server.ts` (ISR). `query`: parâmetros que entram na chave. |
| `Metadata` | `{ title?, description?, openGraph?, twitter?, alternates?, robots?, icons?, ... }` | `export const metadata` de `layout.tsx`, `page.tsx` e `page.server.ts`. Veja [metadata](metadata). |
| `MetadataArgs` | `{ params; searchParams; data? }` | Argumento de `generateMetadata`. |
| `Viewport` | `{ width?; initialScale?; themeColor?; colorScheme?; ... }` | `export const viewport`. |
| `RoutePolicy` | `{ type: "public" }`, `{ type: "authenticated"; redirect? }` ou `{ type: "roles"; roles; redirect? }` | `export const policy` de layouts, `page.server.ts` e `route.ts`. |
| `RouteHandlerContext` | `{ params: Promise<Params> }` | Segundo argumento de um route handler. |
| `SessionView` | `{ user: string; data: Record<string, unknown> }` | Retorno de `useSession`. |
| `LinkProps` | atributos de `<a>` + `href`, `replace`, `prefetch` | Props de `Link`. |
| `CachedProps` | `{ id; ttl?; tags?; children }` | Props de `Cached`. |
| `ActionIssue` | `{ path: string; message: string }` | Um erro de validação; `path` é um JSON Pointer (`/titulo`). |

```tsx
export default function Tarefa({ params, data }: PageProps<Data>) { … }
```

### O que `page.server.ts` exporta

Não são funções do pacote, mas convenções que o framework lê:

| Export | Tipo | Para quê |
|---|---|---|
| `loader` | `(args: LoaderArgs) => unknown` | Dados da página, rodados no servidor. O resultado chega em `data`, normalizado para JSON. |
| `cache` | `PageCache` | Liga o ISR da página. |
| `hydrate` | `boolean` | `false`: a página sai só com HTML e CSS, sem JS. `true`: hidrata mesmo que o build não veja interação. Sem o export, vale a detecção do build. |
| `policy` | `RoutePolicy` | Quem pode ver a página, checado no Rust. |
| `metadata` / `generateMetadata` | `Metadata` / `(args, parent) => Metadata` | Metadata da página, com os dados do loader em `args.data`. |

```ts app/tarefas/page.server.ts
export const cache: PageCache = { revalidate: 30, tags: ["tarefas"] };
```

## `@oxact/server/headers`

### `headers`

```ts
function headers(): Promise<ReadonlyHeaders> & ReadonlyHeaders
```

Headers da requisição, sem o cookie de sessão e os do transporte. No loader, em
`generateMetadata`, em route handlers, no proxy e no render do SSR. Deixa a
página fora do ISR.

```ts
const idioma = (await headers()).get("accept-language");
```

### `cookies`

```ts
function cookies(): Promise<RequestCookies> & RequestCookies
```

`get(nome)`, `getAll()`, `has(nome)`; em route handlers e no proxy, também
`set(nome, valor, opções)` e `delete(nome)`. Opções: `path`, `domain`,
`maxAge`, `expires`, `httpOnly` (padrão `true`), `secure`, `sameSite` (padrão
`lax`), `partitioned`, `priority`.

```ts
(await cookies()).set("tema", "escuro", { maxAge: 60 * 60 * 24 * 365 });
```

### `connection`

```ts
function connection(): Promise<void>
```

Marca a página como dependente da requisição (fora do ISR), sem ler nada.

## `@oxact/server/proxy`

### `ProxyResponse`

```ts
class ProxyResponse extends Response {
  static next(init?: { headers?: HeadersInit; request?: { headers?: HeadersInit } }): ProxyResponse
  static rewrite(destination: string | URL, init?): ProxyResponse
  static redirect(url: string | URL, status?: number): ProxyResponse   // padrão: 307
  static json(data: unknown, init?: ResponseInit): ProxyResponse
  readonly cookies: ResponseCookies  // set, delete, get, getAll
}
```

O que `app/proxy.ts` devolve. Veja [proxy](proxy). Tipos: `ProxyRequest`
(`Request` com `nextUrl` e `cookies`) e `ProxyConfig` (`{ matcher }`).

## `@oxact/server/actions`

### `action`

```ts
function action<S, R>(
  options: { input: S; policy: Policy; rateLimit?: RateLimit },
  handler: (input: Saída<S>, ctx: { session: ActionSession }) => R | Promise<R>,
): (input: Entrada<S>) => Promise<R>
```

Define uma server action. Use só em arquivos com `"use server"`, e todo export desses arquivos precisa ser criado com `action()`.

| Opção | Tipo | Padrão | Para quê |
|---|---|---|---|
| `input` | schema Zod 4 (ou Standard Schema com `toJSONSchema()`) | obrigatório | Valida o input, em Rust (JSON Schema) e depois no JS. |
| `policy` | `"public"`, `"authenticated"` ou `{ roles: string[] }` | obrigatório | Quem pode chamar. Os papéis vêm de `session.data.roles`. |
| `rateLimit` | `{ max: number; perSeconds: number }` | 60 por 60 s | Limite por IP e por action. |

O retorno da action é normalizado para JSON. No navegador, a action importada vira uma função que faz o `POST`; aceita o input direto ou um `FormData` (em `<form action>` e `useActionState`).

```ts
export const criar = action({ input: z.object({ titulo: z.string() }), policy: "authenticated" }, async ({ titulo }, { session }) => ({ titulo, autor: session.user }));
```

Chamada direto no servidor (uma action chamando outra), a função valida o input e roda sem sessão.

### `ActionSession`

```ts
interface ActionSession {
  readonly user: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  signIn(user: string, data?: Record<string, unknown>): void;
  signOut(): void;
}
```

`signIn` e `signOut` valem quando a action termina sem erro: o Rust grava ou apaga o cookie. Os dados precisam caber no cookie (cerca de 3,8 KB) e ficam legíveis para o usuário.

```ts
session.signIn(usuario.email, { nome: usuario.nome, roles: ["admin"] });
```

### `ActionError`

O mesmo de `@oxact/client`. Na action, lance para devolver uma mensagem ao usuário (código `action`, status `400`). Qualquer outro erro vira `internal`, sem mensagem.

```ts
if (saldo < valor) throw new ActionError("saldo insuficiente");
```

### `hashPassword` e `verifyPassword`

```ts
function hashPassword(password: string): Promise<string>
function verifyPassword(password: string, hash: string): Promise<boolean>
```

Argon2id em Rust, fora do event loop.

```ts
const ok = await verifyPassword(senha, usuario.hash);
```

### Tipos

`Policy`, `RateLimit`, `ActionSession`, `ActionContext` (`{ session }`), `ActionOptions<S>` e `ActionReply`.

## `@oxact/server/cache`

Cache em memória, compartilhado por todos os isolates do processo e, com Redis ou disco configurado, entre réplicas ou restarts. Valores passam por JSON. Veja [Cache e ISR](cache).

### `cache.get`

```ts
cache.get<T>(key: string): T | undefined
```

```ts
const recados = cache.get<string[]>("mural") ?? [];
```

### `cache.set`

```ts
cache.set(key: string, value: unknown, options?: { ttl?: number; tags?: string[] }): void  // ttl padrão: 60 s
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

Como `cache.get`, mas, se faltar na memória, consulta o store compartilhado (Redis ou disco) e repõe a memória. Sem store, responde o mesmo que `get`.

```ts
const recados = (await cache.lookup<string[]>("mural")) ?? [];
```

### `cache.wrap`

```ts
cache.wrap<T>(key: string, compute: () => T | Promise<T>, options?: CacheOptions): Promise<T>
```

Devolve do cache (memória, depois o store compartilhado) ou calcula, guarda e devolve. Chamadas simultâneas com a mesma chave no mesmo isolate esperam o mesmo cálculo.

```ts
const cotacao = await cache.wrap("cotacao:usd", buscarCotacao, { ttl: 60, tags: ["cotacao"] });
```

### `revalidateTag`

```ts
function revalidateTag(...tags: string[]): void
```

Invalida os dados, os fragmentos `<Cached>` e as páginas ISR com essas tags.

```ts
revalidateTag("tarefas");
```

### `revalidatePath`

```ts
function revalidatePath(...paths: string[]): void
```

Invalida as páginas ISR desses caminhos, com qualquer query.

```ts
revalidatePath("/tarefas", "/");
```

### Tipos

`CacheOptions` (`{ ttl?: number; tags?: string[] }`).

## `@oxact/server/after`

### `after`

```ts
function after(task: (() => unknown) | PromiseLike<unknown>): void
```

Roda `task` depois que a resposta foi enviada (na action e no proxy, assim que o JS respondeu). Vale na página, no loader, em `generateMetadata`, em actions, em route handlers e no proxy; fora de uma requisição, lança erro. Cada lote tem 10 s; erros vão para o log e para o span. Veja [Observabilidade](observabilidade#after).

```ts
after(() => registrarVisita(params.id));
```

## `@oxact/server/db`

Banco configurado por `DATABASE_URL`. Pool, TLS e credenciais ficam em Rust. Veja [Dados e banco](dados).

Parâmetros aceitam valores JSON. `Date` vira texto ISO 8601, `undefined` vira `null`, `bigint` vira texto e `Uint8Array` vira base64. Os marcadores são `$1, $2…` no Postgres e `?` no SQLite e no MySQL.

### `db.sql`

```ts
db.sql<T = Row>`…${valor}…`: Promise<T[]>
```

Cada `${valor}` vira parâmetro, nunca SQL. O marcador certo para o banco é escolhido sozinho.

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

Linhas como listas, na ordem das colunas.

```ts
const linhas = await db.values("select id, titulo from tarefas");
```

### `db.execute`

```ts
db.execute(sql: string, params?: readonly unknown[]): Promise<{ rowsAffected: number; lastInsertId: number | null }>
```

Para `INSERT`, `UPDATE`, `DELETE` e DDL.

```ts
const { rowsAffected } = await db.execute("delete from tarefas where id = ?", [id]);
```

### `db.transaction`

```ts
db.transaction<T>(fn: () => T | Promise<T>): Promise<T>
```

Tudo dentro de `fn`, inclusive consultas do Drizzle, usa a mesma conexão. Confirma se `fn` terminar e desfaz se lançar. Uma transação dentro de outra reaproveita a de fora.

```ts
await db.transaction(async () => { await db.execute(debitar, [a]); await db.execute(creditar, [b]); });
```

### `db.dialect`

```ts
db.dialect(): "postgresql" | "sqlite" | "mysql"
```

Lança `banco não configurado: defina DATABASE_URL` sem banco.

```ts
const pg = db.dialect() === "postgresql";
```

### `raw`

```ts
function raw(sql: string, params?: readonly unknown[], mode?: "rows" | "execute"): Promise<RawResult>
// RawResult = { columns: string[]; rows: unknown[][]; rowsAffected: number; lastInsertId: number | null }
```

A chamada de baixo nível que as outras usam. Respeita a transação atual.

```ts
const { columns, rows } = await raw("select * from tarefas");
```

### Tipos

`Dialect`, `Row` (`Record<string, unknown>`) e `RawResult`.

## `@oxact/server/drizzle`

### `drizzleProxy`

```ts
function drizzleProxy(): (sql: string, params: unknown[], method: "run" | "all" | "values" | "get" | "execute") => Promise<{ rows: unknown }>
```

O callback para os drivers proxy do Drizzle: `drizzle-orm/sqlite-proxy`, `pg-proxy` ou `mysql-proxy`.

```ts
export const orm = drizzle(drizzleProxy(), { schema });
```

Transações do Drizzle (`orm.transaction`) não funcionam por aqui: o proxy recusa `BEGIN`, `COMMIT` e `ROLLBACK`. Use `db.transaction(async () => { … })` com as consultas do `orm` dentro.

## `@oxact/server/kysely`

### `OxactDialect`

```ts
class OxactDialect implements Dialect {
  constructor(options?: { dialect?: "postgresql" | "sqlite" | "mysql" });
}
```

Dialeto do Kysely sobre o `db`. Informe `dialect` quando criar o Kysely no nível do módulo: no build, o módulo é avaliado sem banco. Sem a opção, o dialeto vem de `DATABASE_URL`. Transações do Kysely funcionam; `streamQuery` não é suportado.

```ts
export const kysely = new Kysely<DB>({ dialect: new OxactDialect({ dialect: "postgresql" }) });
```

Tipo: `OxactDialectOptions`.

## `@oxact/vite`

### `oxact`

```ts
function oxact(options?: {
  appDir?: string;                 // padrão: "app"
  images?: ImageOptions;           // remotePatterns, sizes, formats, qualities…
  inlineCss?: number | false;      // teto do CSS inline em brotli (padrão 14 KB)
  autoHydrate?: boolean;           // página sem interação sem JS (padrão: sim)
  speculation?: "prefetch" | "prerender" | false; // padrão: "prefetch"
  budgets?: BudgetOptions;         // js, css, fonts, images, strict
  rsc?: boolean;                   // React Server Components (padrão: o rsc do oxact.config)
}): PluginOption[]
```

O plugin que lê as rotas de `app/`, separa os módulos `"use server"` e gera os entries do cliente e do servidor. Vai junto com o plugin do React:

```ts vite.config.ts
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [react(), oxact()] });
```

Tipo: `OxactOptions`.

### `defineConfig`

```ts
function defineConfig(config: OxactConfig): OxactConfig
```

Tipos do [`oxact.config.ts`](configuracao#oxact-config-ts). Não é o
`defineConfig` do Vite: este fica no `oxact.config.ts`.

## Uso interno

Estes exports existem para o código que o plugin gera. Não importe no app; podem mudar sem aviso:

- `@oxact/client/start` (`startClient`) e `@oxact/client/actions` (`createServerReference`);
- `@oxact/server` (`createServerApp`; `defineServer`, uma API de baixo nível que renderiza qualquer árvore React por requisição);
- `registerActions`, `actionsManifest` e `runAction` de `@oxact/server/actions`;
- `@oxact/router`, a base de `@oxact/client`. Importe de `@oxact/client`.
