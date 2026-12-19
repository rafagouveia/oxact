# Compatibilidade

Regra geral (ADR-0007): o servidor roda num V8 sem Node, com as APIs Web do
WinterTC. **Se roda no Cloudflare Workers, tende a rodar aqui.**

| Ferramenta | Situação | Como |
|---|---|---|
| React 19 (Suspense, `use`, transitions) | ✅ testado | SSR em streaming + hidratação |
| Zod 4 | ✅ testado | schemas das actions |
| SQLite | ✅ testado | `DATABASE_URL=sqlite:` |
| Postgres | ✅ testado (camada Rust e ops) | `DATABASE_URL=postgres://` |
| MySQL / MariaDB | ⚠️ compila, sem teste com servidor | `DATABASE_URL=mysql://` |
| Drizzle ORM | ✅ testado (sqlite-proxy) | `@oxact/server/drizzle` |
| Kysely | ✅ testado (SQLite, transações) | `@oxact/server/kysely` |
| Prisma | ⏳ não suportado ainda | exige o query compiler em WASM no bundle |
| Tailwind v4, CSS Modules, CSS global | ✅ testado (Tailwind: `tests/smoke/tailwind.mjs`) | CSS no SSR em dev e produção, num `<link>` só |
| Bibliotecas de UI (shadcn/ui, Radix…) | ✅ esperado | são React + CSS |
| `fetch`, `Request`, `Response`, `Headers` | ✅ testado | allowlist `OXACT_ALLOW_NET` |
| Web Crypto (`crypto.subtle`, `randomUUID`) | ✅ testado | `deno_crypto` |
| SDKs com suporte a Workers (Stripe, OpenAI, Resend…) | ⚠️ esperado | precisam de `fetch` liberado |
| `Intl` (pt-BR etc.) | ✅ testado | dados ICU embutidos |
| APIs do Node (`fs`, `net`, `child_process`) | ❌ por decisão | use as ops do framework |
| Drivers JS de banco (`pg`, `postgres`, `mysql2`) | ❌ por decisão | use `db` (driver em Rust) |
| Módulos nativos (`sharp`, `bcrypt`) | ❌ | `hashPassword`/`verifyPassword` e o otimizador de imagens em Rust |
| `next/image` | ✅ equivalente | `<Image>` de `@oxact/client/image` e `/_oxact/image` (AVIF/WebP em Rust; SVG servido como está); `next/image` direto pela camada `@oxact/next/image` (`preload`, `loader`, props legadas) |
| `next/font` (`google`, `local`) | ✅ equivalente | `googleFont`/`localFont` de `@oxact/client/font`; `next/font/*` convertido no build pelo `nextCompat()` ou pelo codemod |
| `next/script` | ✅ equivalente (sem `worker`) | `<Script>` de `@oxact/client/script`; script inline (`children`) pela camada `@oxact/next/script` |
| Imagem de entrada AVIF, GIF animado, SVG | ⚠️ servidos como estão | sem redimensionar (não há decodificador AV1 nem rasterização no processo) |

## APIs do Next.js

Para migrar um app inteiro: `npx oxact migrate <pasta>` e o guia
[Migrar do Next.js](guia/migrar-do-next.md), com a tabela **API por API** do
`next/*` (gerada de `packages/next/src/compat.ts`). Resumo da camada:

| Módulo | Situação | Como |
|---|---|---|
| `next/link`, `next/form`, `next/web-vitals` | ✅ / ⚠️ | `Link` da camada aceita `href` objeto, `legacyBehavior`, `scroll`; `Form` e `useReportWebVitals` são os nativos |
| `next/navigation` | ✅ / ⚠️ | `usePathname`, `useSearchParams`, `useParams`, `notFound`, `forbidden`, `unauthorized` nativos; `useRouter` (`forward`, `{ scroll }`), `redirect`/`permanentRedirect` (307/308), `useSelectedLayoutSegment(s)` (com slots, no SSR) e `unstable_rethrow` pela camada; `useServerInsertedHTML` ❌ |
| `next/headers` | ✅ | `headers`, `cookies`, `connection` e `draftMode` nativos |
| `next/server` | ⚠️ | `NextResponse` (`next`, `rewrite`, `redirect`, `json`, `cookies`) e `NextRequest` (`nextUrl`, `cookies`) sobre `Request`/`Response`; `after()` é o de `@oxact/server/after`; `userAgent` ❌ |
| `next/cache` | ⚠️ | `revalidateTag` (perfil ignorado), `revalidatePath`, `updateTag`, `unstable_cache` → `cache.wrap`, `unstable_noStore`; `cacheLife`/`cacheTag` nativos (`"use cache"` fica como está) |
| `next/dynamic` | ⚠️ | `React.lazy` + `Suspense`, `loading` e `ssr: false` |
| `next/og`, `next/head`, `next/router`, `next/document`, `next/app`, `next/amp`, `next/config` | ❌ | erro de build com a sugestão |
| `next.config` | ⚠️ | `redirects`, `rewrites` (internos), `headers`, `images`, `trailingSlash`, `env`, `output`, `compress` → `oxact.config.ts`; `i18n` → `i18n` (com `NEXT_LOCALE`); `basePath` ❌ |

| API do Next | Situação | No oxact |
|---|---|---|
| Route handlers (`route.ts`) | ✅ testado | `GET`…`OPTIONS` com `Request`/`Response`, streaming e SSE; 405, corpo, rate limit e CSRF no Rust |
| `next/headers` (`headers`, `cookies`, `connection`) | ✅ testado | `@oxact/server/headers`; no componente, só no SSR |
| `middleware.ts` / `proxy.ts` | ✅ testado | `app/proxy.ts` com `matcher`; `ProxyResponse` no lugar de `NextResponse`; não roda para arquivos estáticos |
| `redirects`, `rewrites`, `headers` do `next.config` | ✅ testado | `oxact.config.ts`, aplicado em Rust; rewrite só para dentro do app; `basePath` não (`i18n` tem seção própria) |
| `metadata`, `generateMetadata`, `viewport` | ✅ testado | Open Graph, Twitter, canonical, `alternates`, robots, icons, `title.template` |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | ✅ testado | na raiz de `app/`, com cache no Rust; `generateSitemaps` não |
| `opengraph-image`, `icon.tsx` (gerados) | ❌ ainda não | — |
| `error.tsx`, `not-found.tsx`, `global-error.tsx` | ✅ testado (`global-error.tsx` sem smoke test) | `error.tsx` também no SSR (500) |
| `forbidden()`, `unauthorized()` | ✅ testado | com `forbidden.tsx`/`unauthorized.tsx`; e `export const policy` checada no Rust |
| React Server Components (`"use client"`, Server Components `async`) | ✅ testado (`tests/smoke/rsc.mjs`, `rsc-hmr.mjs`) | `rsc: true` ([ADR-0014](adr/0014-react-server-components.md), [guia](guia/rsc.md)); só servidor → cliente; navegação por Flight em `/_oxact/rsc/...`; página sem `"use client"` sai sem JS |
| Server Functions em Flight (`"use server"` inline, `<form action>` sem JS, `decodeReply`/`decodeAction`) | ❌ por decisão | actions JSON validadas em Rust (ADR-0003); o servidor não desserializa Flight do navegador |
| PPR / Cache Components (`cacheComponents`, `experimental_ppr`) | ✅ testado (`tests/smoke/ppr.mjs`, `ppr-build.mjs`) | `export const ppr = true` no `page.server.ts` ([ADR-0017](adr/0017-ppr-nativo.md), [guia](guia/ppr.md)); o shell sai do cache do Rust, os buracos são os `<Suspense>` que leem a requisição ou um `<Dynamic>`; não no modo RSC; `oxact migrate` troca `experimental_ppr` por `ppr` |
| `"use cache"`, `cacheLife`, `cacheTag` | ✅ testado (`tests/unit/use-cache.test.mjs`) | açúcar sobre `cache.wrap` e o cache de fragmento ([guia](guia/use-cache.md)); só funções do nível do módulo; `"use cache"` no topo do arquivo, `"use cache: private"` e componente no modo RSC não; `oxact migrate` mantém a diretiva e troca `cacheLife`/`cacheTag` de `next/cache` pelos nativos |
| `unstable_cache`, `updateTag`, `refresh`, `revalidateTag(tag, perfil)` | ❌ por decisão (⚠️ pela camada `next/*`) | `cache.wrap`, `revalidateTag(tag)` e o refresh depois da action; `@oxact/next/cache` mantém essas APIs sobre o `cache.wrap` (o perfil do `revalidateTag` é ignorado) |
| Pré-renderização guiada por tráfego (TPR do Vinext) | ✅ testado (`tests/smoke/ppr-build.mjs`) | `server.warm` no `oxact.config.ts` (sem CDN): `warm.json` com as URLs mais acessadas, aquecidas no boot; `oxact build --warm` |
| Rotas paralelas (`@slot`, `default.tsx`) | ✅ testado (`tests/smoke/fase15d.mjs`, SSR e RSC) | o layout recebe cada slot como prop; `default.tsx` obrigatório (erro de build, como no Next 16); `loading`/`error` por slot; o slot sem página mantém o estado na navegação ([guia](guia/rotas-paralelas.md)) |
| Rotas interceptadas (`(.)`, `(..)`, `(..)(..)`, `(...)`) | ✅ testado no SSR; ❌ no RSC | só dentro de um slot; na navegação abre no slot, recarregando abre a página cheia, voltar fecha; no modo RSC o link abre a página cheia |
| `template.tsx` | ❌ por decisão (⚠️ pelo codemod) | o layout não remonta; use `key`. `oxact migrate` troca por `layout.tsx` quando a pasta não tem um |
| i18n (`[lang]` + middleware; `i18n` do Pages Router) | ✅ testado (`tests/smoke/fase15d.mjs`) | `i18n` no `oxact.config.ts`; negociação, redirect e rewrite em Rust antes do proxy; `useLocale`/`getLocale`; `Link` mantém o locale; `hreflang` automático; cache por locale ([guia](guia/i18n.md)) |
| `next-intl` | ⚠️ via `use-intl` | `next-intl` exige `next/*`; o núcleo `use-intl` funciona com as mensagens do loader |
| `draftMode()` | ✅ testado (`tests/smoke/fase15d.mjs`) | `@oxact/server/headers`; cookie `rr_draft` assinado pelo Rust; fora do ISR, SSG e `<Cached>`; `SameSite=Lax` ([guia](guia/draft-mode.md)) |
| `middleware.ts` com `matcher` de lookahead | ⚠️ pelo codemod | o matcher em Rust não tem lookahead: o teste vai para o começo do `app/proxy.ts`, em JS |
| Server Component `async` (página) | ⚠️ pelo codemod | vira `loader` no `page.server.ts` (modo SSR); no modo RSC fica como está |
| `generateStaticParams`, `dynamicParams`, `dynamic` | ✅ testado (`tests/smoke/ssg.mjs`) | no `page.server.ts`; o HTML vai pré-renderizado e comprimido para o dist e o executável, e entra no ISR no boot; `revalidate` de segmento não (use `cache`) |
| `output: 'export'` | ✅ testado | `oxact build --static <pasta>`; falha com a lista do que exige servidor; `<Image>` precisa de `images.unoptimized` |
| Server Actions em `<form action>` sem JS | ✅ testado (com o JS desligado, `tests/smoke/forms.mjs`) | POST na própria URL, 303 ou re-render com o estado do `useActionState`; sem Flight; `useActionState` com `permalink` não |
| `useActionState` | ✅ testado | recebe `{ ok, data }` ou `{ ok: false, error }` em vez de lançar |
| `FormData` com `File` em actions | ✅ testado | `action({ upload: { maxBytes, maxFiles, types } })`, tipo pelos magic bytes, `File` lido sob demanda |
| `next/form` (`<Form>`) | ✅ equivalente | `<Form>` de `@oxact/client`: GET com navegação no cliente e prefetch |
| `typedRoutes` (`Link href`, `PageProps<'/rota'>`) | ✅ testado (`tsc`, `tests/unit/typed-routes.test.mjs`) | `.oxact/routes.d.ts` gerado pelo plugin, ligado por padrão; também `redirect()` e `router.push` |
| MCP do dev (`next-devtools-mcp`) | ✅ equivalente | `/_oxact/mcp` no `oxact dev`: rotas, erros com source map, logs do servidor e do navegador, cache, tempos, config e build |
| `AGENTS.md` do `create-next-app` | ✅ | `create-oxact` gera `AGENTS.md` e `.mcp.json` |
| `useReportWebVitals` | ✅ testado (`tests/smoke/vitals.mjs`) | `@oxact/client`; LCP, INP, CLS, FCP e TTFB, com `endpoint` por `sendBeacon` |

## Além do Next

| Recurso | Situação | No oxact |
|---|---|---|
| WebSocket num route handler | ✅ testado (`tests/smoke/realtime.mjs`, cliente Node e navegador, dev e produção) | `export const WEBSOCKET` no `route.ts`; conexões, tópicos e `ws.data` no Rust (tópicos entre réplicas com Redis; testado também no modo RSC); origem, policy, limites e rate limit antes do JS |
| Cron | ✅ testado | `app/cron/<nome>.ts` com `export const schedule`; sem sobreposição; uma réplica por horário com Redis (`SET NX PX`) ou `--cron-lock`; não roda no dev |
| Restart sem downtime | ✅ testado (`tests/smoke/handoff.mjs`: 0 falhas sob carga) | `oxact start --handoff`: passa os sockets por fd; só Linux e macOS |
| Revogação e rotação de sessão | ✅ testado | `session.revoke()`, `session.revokeAll()`, `OXACT_PREVIOUS_SECRETS`, `--session-sliding`; lista compartilhada entre réplicas e persistida com Redis (ou disco) |

Plataformas com binário pré-compilado: Linux x64 e arm64 (glibc), macOS arm64.
Testado de ponta a ponta em Linux x64.
