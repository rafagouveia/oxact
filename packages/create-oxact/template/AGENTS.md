# AGENTS.md

Guia para agentes de código (Claude Code, Cursor, Codex…) neste app oxact.
O oxact é um framework React no estilo do Next.js: um binário Rust com o
V8 embutido faz o SSR em streaming, o ISR, as server actions e a segurança.
Não há Node em produção.

## Comandos

- `npm run dev`: servidor de desenvolvimento com HMR em http://127.0.0.1:3000.
- `npm run build`: build de produção em `dist/` (Vite, snapshot do V8, SSG).
- `npm run build:binary`: o app inteiro num executável (`dist/app`).
- `oxact build --static site/`: site estático (falha se algo precisar de servidor).
- `npx tsc --noEmit`: confere os tipos, inclusive as rotas tipadas.

## MCP do dev server

Com `npm run dev` rodando, `http://localhost:3000/_oxact/mcp` é um servidor
MCP (Streamable HTTP, só localhost). O `.mcp.json` deste projeto já o registra
no Claude Code. Use antes de adivinhar:

- `list_routes`: rotas de `app/` com tipo, policy, cache (ISR/SSG), loader,
  slots (`@slot`, interceptações) e a config de i18n;
- `get_errors`: erros de SSR com a stack nos arquivos do app, e os do navegador;
- `get_logs`: terminal, `console` do servidor e do navegador;
- `get_render_times`, `get_cache_stats`, `get_config`, `get_build_report`.

## Convenções

- **Rotas por arquivos em `app/`**: `page.tsx`, `layout.tsx` (o raiz renderiza
  `<html>`), `loading.tsx`, `error.tsx`, `not-found.tsx`, `forbidden.tsx`,
  `unauthorized.tsx`, `route.ts` (route handler), `proxy.ts`. Segmentos
  `[id]`, `[...slug]`, `[[...slug]]` e grupos `(nome)`. Pastas com `_` não
  são rotas.
- **Rotas paralelas**: `@nome/` ao lado de um `layout.tsx` vira a prop `nome`
  do layout (`LayoutProps<"nome">`). Todo slot precisa de `default.tsx` (erro
  de build sem ele). O slot sem página para a URL mostra o `default` no
  carregamento e mantém o que mostrava na navegação no cliente.
- **Rotas interceptadas**: dentro de um slot, `(.)foto/[id]`, `(..)x`,
  `(..)(..)x` ou `(...)x` abrem a rota dentro do slot na navegação no cliente
  (o modal); abrindo a URL direto, a página cheia. Voltar fecha. Para fechar o
  modal ao navegar para outra página, crie `@modal/[...todo]/page.tsx` que
  devolve `null`. No modo RSC os slots funcionam, mas a interceptação e a
  memória do slot na navegação não (a página cheia abre).
- **i18n**: `i18n: { locales, defaultLocale, prefixDefault?, domains? }` na
  config e as páginas em `app/[lang]/`. O Rust negocia (cookie
  `OXACT_LOCALE`, depois `Accept-Language`) e redireciona antes do JS; o
  `proxy.ts` vê o caminho com o locale. `useLocale()` (componentes) e
  `getLocale()` (`@oxact/server/headers`, no servidor). `Link` mantém o
  locale (`locale="en"` troca, `locale={false}` desliga). `hreflang` sai
  sozinho. Dicionários: `defineDictionaries` de `@oxact/server/i18n`.
- **Draft mode**: `draftMode().enable()` num route handler protegido por
  segredo (`/api/preview?secret=...`); `draftMode().isEnabled` na página. O
  Rust assina o cookie `rr_draft` e, com ele, nada vem do cache nem vai para ele.
- **Dados no servidor**: `page.server.ts` ao lado da página, com `loader`,
  `cache` (ISR), `metadata`/`generateMetadata`, `policy`, `hydrate`,
  `generateStaticParams`, `dynamicParams` e `dynamic`. Esse arquivo nunca vai
  para o navegador. A página recebe `PageProps<typeof dados>` ou
  `PageProps<"/rota/[id]">`.
- **Dois modos** (veja `oxact.config.ts`):
  - **SSR (padrão, sem `rsc`)**: não há Server Components; o componente da
    página roda no servidor e no navegador. Não importe banco nem segredos no
    `page.tsx`; use o `loader`.
  - **RSC (`rsc: true`)**: layouts e páginas são Server Components (podem ser
    `async`, buscar dados e importar o banco; não têm estado, efeitos nem
    handlers). Estado e eventos ficam em arquivos com `"use client"`, que
    recebem props serializáveis (sem funções; actions são importadas direto).
    `error.tsx` precisa de `"use client"`. `useRouter`/`useSession`/hooks só
    em Client Components. `"use server"` dentro de função não existe: actions
    ficam em módulos `"use server"`. `<Cached>` só com conteúdo de servidor.
- **Mutações**: arquivos com `"use server"` que só exportam
  `action({ input: z.object(...), policy, rateLimit?, upload? }, handler)`.
  Toda action declara `policy` (`"public"`, `"authenticated"` ou
  `{ roles: [...] }`). O Rust valida CSRF, sessão, policy, rate limit e o JSON
  Schema do Zod **antes** do JS. Erros para o usuário: `throw new ActionError(...)`.
- **Formulários**: `<form action={minhaAction}>` funciona sem JavaScript.
  `useActionState(minhaAction, null)` recebe `{ ok, data }` ou
  `{ ok: false, error }`. `<Form action="/busca">` para buscas (GET).
- **Arquivos**: `upload: { maxBytes, maxFiles, types }` na action e
  `z.file()` no schema; o arquivo chega como `File`.
- **Sessão**: `session.signIn(user, data)` numa action; `useSession()` no
  componente. Nunca leia o cookie `rr_session`.
- **Cache**: `export const cache = { revalidate, tags, query }` no
  `page.server.ts`; `revalidateTag`/`revalidatePath` de
  `@oxact/server/cache` numa action. Quem tem sessão nunca vê página do cache.
  `headers()`/`cookies()` deixam a página fora do ISR.
- **Banco**: `DATABASE_URL` e `db` de `@oxact/server/db` (ou Drizzle/Kysely).
  `fetch` no servidor só alcança hosts de `OXACT_ALLOW_NET`.
- **Navegação**: `Link`, `useRouter`, `redirect()`, `notFound()` de
  `@oxact/client`. As rotas são tipadas (`.oxact/routes.d.ts`, gerado
  pelo plugin): um `href` errado é erro do `tsc`.
- **Config**: `oxact.config.ts` com `defineConfig` de `@oxact/vite`
  (redirects, rewrites, headers, images, server). O Rust aplica sem rodar JS.
- **Sem APIs do Node no código do app** (`fs`, `process`, `Buffer`): o servidor
  é o V8 com as APIs Web (`fetch`, `Request`, `crypto`, `TextEncoder`).
