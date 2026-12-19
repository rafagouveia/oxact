---
titulo: Bibliotecas
descricao: Quais bibliotecas e APIs rodam no servidor do Oxact e o que usar no lugar do que não roda.
---

Esta página responde "essa biblioteca funciona aqui?". Ela traz a regra geral, a tabela do que já foi testado e as alternativas para o que não roda.

## A regra geral

O código de servidor roda num V8 embutido, **sem Node**. O que existe são as APIs Web padronizadas pelo WinterTC (o mesmo conjunto que Cloudflare Workers, Deno e Vercel Edge oferecem): `fetch`, `Request`, `Response`, streams, `URL`, Web Crypto.

:::dica Regra prática
Se a biblioteca roda no Cloudflare Workers, ela tende a rodar aqui. Se ela pede `fs`, `net`, `child_process` ou um módulo nativo (`.node`), não roda.
:::

No navegador nada muda: o código do cliente é React comum, empacotado pelo Vite.

## APIs disponíveis no servidor

| Grupo | Globais |
|---|---|
| Rede | `fetch`, `Request`, `Response`, `Headers`, `FormData` (o `fetch` só alcança os hosts de `OXACT_ALLOW_NET`) |
| Streams | `ReadableStream`, `WritableStream`, `TransformStream` e afins |
| Texto e dados | `TextEncoder`, `TextDecoder`, `TextEncoderStream`, `TextDecoderStream`, `atob`, `btoa`, `structuredClone`, `Blob`, `File` |
| URL | `URL`, `URLSearchParams` |
| Criptografia | `crypto.subtle`, `crypto.randomUUID()`, `crypto.getRandomValues()` |
| Eventos e cancelamento | `Event`, `EventTarget`, `CustomEvent`, `AbortController`, `AbortSignal`, `DOMException` |
| Tempo | `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval`, `performance` |
| Internacionalização | `Intl` completo, com os dados ICU embutidos (pt-BR e os demais idiomas) |
| Outros | `console` (saída no terminal do processo) |

Não existem `process`, `Buffer`, `require`, `__dirname`, `setImmediate` nem `WebSocket`. A ausência é proposital: muitas bibliotecas detectam o Node por essas globais e trocariam para um caminho que não funciona aqui.

## Tabela de compatibilidade

| Ferramenta | Situação | Como usar |
|---|---|---|
| React 19 (Suspense, `use`, transitions) | ✅ testado | SSR em streaming e hidratação |
| Zod 4 | ✅ testado | schemas das actions |
| SQLite | ✅ testado | `DATABASE_URL=sqlite:` |
| Postgres | ✅ testado (camada Rust e ops) | `DATABASE_URL=postgres://` |
| MySQL / MariaDB | ⚠️ compila, sem teste com servidor | `DATABASE_URL=mysql://` |
| Drizzle ORM | ✅ testado (sqlite-proxy) | `@oxact/server/drizzle` |
| Kysely | ✅ testado (SQLite, transações) | `@oxact/server/kysely` |
| Prisma | ⏳ não suportado ainda | exige o query compiler em WASM no bundle |
| Tailwind v4, CSS Modules, CSS global | ✅ testado (Tailwind com `@tailwindcss/vite`) | CSS no SSR em dev e produção, num `<link>` só |
| Bibliotecas de UI (shadcn/ui, Radix…) | ✅ esperado | são React e CSS |
| `fetch`, `Request`, `Response`, `Headers` | ✅ testado | liberar hosts em `OXACT_ALLOW_NET` |
| Web Crypto (`crypto.subtle`, `randomUUID`) | ✅ testado | global `crypto` |
| SDKs com suporte a Workers (Stripe, OpenAI, Resend…) | ⚠️ esperado | precisam do host liberado no `fetch` |
| `Intl` (pt-BR etc.) | ✅ testado | dados ICU embutidos |
| APIs do Node (`fs`, `net`, `child_process`) | ❌ por decisão | use as APIs do framework |
| Drivers JS de banco (`pg`, `postgres`, `mysql2`) | ❌ por decisão | use `db` (driver em Rust) |
| Módulos nativos (`sharp`, `bcrypt`) | ❌ | `hashPassword`/`verifyPassword` em Rust |

✅ testado: há teste no repositório. ✅ esperado / ⚠️ esperado: segue a regra geral, sem teste próprio. ⚠️ compila: o código existe, sem teste contra um servidor real.

## APIs do Next.js

Para migrar um app inteiro, rode `migrate <pasta>`: veja [Migrar do Next.js](migrar-do-next), com a tabela de cada API do `next/*`.

| API do Next | Situação | No Oxact |
|---|---|---|
| Route handlers (`route.ts`) | ✅ testado | [route handlers](route-handlers), com streaming e SSE |
| `next/headers` (`headers`, `cookies`, `connection`) | ✅ testado | `@oxact/server/headers`; no componente, só no SSR |
| `middleware.ts` / `proxy.ts` | ✅ testado | [`app/proxy.ts`](proxy) e `ProxyResponse`; não roda para arquivos estáticos |
| `redirects`, `rewrites` e `headers` do `next.config` | ✅ testado | [`oxact.config.ts`](configuracao#oxact-config-ts), aplicado em Rust |
| `metadata`, `generateMetadata`, `viewport` | ✅ testado | [metadata](metadata) |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | ✅ testado | na raiz de `app/`, com cache |
| `error.tsx`, `not-found.tsx`, `global-error.tsx` | ✅ | `error.tsx` também no SSR |
| `forbidden()`, `unauthorized()` | ✅ testado | com `forbidden.tsx`/`unauthorized.tsx` e `policy` no Rust |
| React Server Components (`"use client"`, Server Components `async`) | ✅ testado | [Server Components](rsc) com `rsc: true`, só no sentido servidor → cliente |
| Server Functions em Flight (`"use server"` inline, `<form action>` sem JS) | ❌ por decisão | [actions](actions) em JSON, validadas em Rust |
| PPR / Cache Components | ✅ testado | [`export const ppr = true`](ppr): o shell sai do cache do Rust, os buracos rodam a cada requisição; não no modo RSC |
| `"use cache"`, `cacheLife`, `cacheTag` | ✅ testado | [açúcar sobre `cache.wrap`](cache#use-cache); só funções do nível do módulo |
| `unstable_cache`, `updateTag`, `refresh` | ❌ por decisão | [`cache.wrap` e `revalidateTag`](cache) |
| Pré-renderização guiada por tráfego (TPR) | ✅ testado | [`server.warm`](ppr#aquecimento-pelo-trafego), sem CDN |
| `opengraph-image`, `icon.tsx` gerados | ❌ ainda não | |
| `template.tsx` | ⚠️ pelo codemod | vira `layout.tsx` quando a pasta não tem um |
| Rotas paralelas e interceptadas | ❌ ainda não | |
| `next/link`, `next/navigation`, `next/image`, `next/font`, `next/server`, `next/cache`... | ✅ / ⚠️ | a camada `@oxact/next` e o plugin `nextCompat()`: [APIs do Next](next-api) |

## Alternativas para o que não roda

| Você usaria | Use no Oxact |
|---|---|
| `pg`, `postgres`, `mysql2`, `better-sqlite3` | [`db`](dados) de `@oxact/server/db`. Pool, TLS e credenciais ficam em Rust. |
| Prisma | Drizzle (`@oxact/server/drizzle`) ou Kysely (`@oxact/server/kysely`) |
| `bcrypt`, `argon2` (nativos) | `hashPassword` e `verifyPassword` de `@oxact/server/actions` |
| `crypto` do Node (`createHash`, `randomBytes`) | `crypto.subtle.digest()`, `crypto.getRandomValues()` |
| `axios`, `node-fetch`, `got` | `fetch` global |
| `Buffer` | `Uint8Array`, `TextEncoder`/`TextDecoder`, `atob`/`btoa` |
| `fs` para ler arquivos do projeto | `import` de JSON ou com `?raw` (o Vite embute no bundle), ou guarde no banco |
| `fs` para gravar arquivos | banco ou um serviço de armazenamento acessado por `fetch` |
| `process.env` | não há em tempo de execução; veja abaixo |
| Redis como cache | [`cache`](cache) de `@oxact/server/cache` (em memória, por processo) |
| `cookie`, `express-session`, `iron-session` | a [sessão](sessao) do framework (`session.signIn`, `useSession`); para outros cookies, `cookies()` de `@oxact/server/headers` |
| `next/headers`, `NextResponse` | `@oxact/server/headers` e `ProxyResponse` de `@oxact/server/proxy` (ou `NextResponse` de `@oxact/next/server`) |
| `sharp` (imagens) | gere as variantes no build ou use um serviço de imagens por `fetch` |

:::aviso Variáveis de ambiente no código
O código do servidor não lê variáveis de ambiente em tempo de execução: não existe `process.env`. As variáveis da página [Configuração](configuracao) configuram o framework. `process.env.NODE_ENV` é substituído por `"production"` no build.
:::

## Como testar uma biblioteca

1. Importe a biblioteca num `page.server.ts` ou numa action e chame a função que você vai usar.
2. Rode `npm run dev`. Se ela usa uma API do Node, o erro aparece no terminal (por exemplo, `process is not defined` ou `Buffer is not defined`).
3. Se ela faz chamadas de rede, libere o host em `OXACT_ALLOW_NET`.
4. Rode `npm run build`. Se ela faz algo no nível do módulo que precisa de rede, banco ou cache, o snapshot falha aqui. Veja [Depurar e diagnosticar](depuracao).

## Plataformas

O CLI tem binário pré-compilado para:

- Linux x64 (glibc)
- Linux arm64 (glibc)
- macOS arm64

Testado de ponta a ponta em Linux x64. Para rodar o Vite no `dev` e no `build`, é preciso Node 24+ ou Bun.
