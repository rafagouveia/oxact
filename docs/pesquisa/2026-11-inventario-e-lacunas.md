# oxact: inventário interno e lacunas contra Next.js 16 e Vinext

> Pesquisa somente leitura, feita em 2026-11-21 sobre o commit `b3d10de` (branch `main`, árvore limpa).
> Caminhos relativos à raiz do repositório. "Confirmado" significa que li o código e, quando deu, reproduzi o problema.
> Os testes rodaram fora do repositório, num app temporário no scratchpad, com o `target/release/oxact` que já
> estava compilado. Não compilei nada.
> O estado do Next.js e do Vinext vem de uma pesquisa na web feita hoje (fontes no fim). O Next.js está na **16.4.5**.

---

## A. Inventário interno

### A.1 O que existe de fato (com o arquivo)

| Área | Recurso | Situação | Onde está |
|---|---|---|---|
| **Runtime** | V8 via `deno_core` 0.413, mais `deno_web`, `deno_fetch` e `deno_crypto` | ✅ | `Cargo.toml:22-30`, `crates/runtime/src/web.rs:26-38` |
| | Pool de isolates: despacho para o menos carregado, recriado quando falha | ✅ | `crates/runtime/src/lib.rs`, `crates/runtime/src/worker.rs`, testes em `crates/runtime/tests/pool.rs` (605 linhas) |
| | Limites por isolate: 30 s por render, 5 s de CPU síncrona, 512 MiB de heap, 64 renders intercalados, buffer de 32 pedaços | ✅ | `crates/runtime/src/lib.rs:54-77` |
| | Snapshot do V8 com React e o app já avaliados, gerado num subprocesso | ✅ | `crates/cli/src/main.rs:181-186`, `crates/server/src/prod.rs:65-69` |
| | APIs Web no servidor: `fetch` com allowlist, Web Crypto, `URL`, timers, `structuredClone`, `performance` | ✅ | `crates/runtime/js/bootstrap.js:61-133` (`fetch` bloqueado em `:68-80`) |
| | Allowlist de headers de resposta: `cache-control`, `content-language`, `link`, `location`, `vary`, `x-robots-tag` | ✅ | `crates/runtime/src/ops.rs:129-138` |
| | `AsyncLocalStorage` | ❌, de propósito (ADR-0011) | `packages/server/src/index.tsx:96-101` |
| **HTTP** | hyper direto no caminho quente (GET/HEAD); axum só para actions e `/_oxact/data` | ✅ | `crates/server/src/http.rs:97-113` |
| | HTTP na thread de cada isolate, com `SO_REUSEPORT` (Linux) | ✅ | `crates/server/src/inline_http.rs:137-216`; padrão em `crates/cli/src/main.rs:203-207` |
| | `TCP_NODELAY`, prazo de 30 s para os headers, encerramento gracioso com SIGTERM | ✅ | `crates/server/src/http.rs:26,52-87`, `crates/server/src/lib.rs:143-163` |
| | Página que termina numa rodada só sai com `Content-Length`; as outras, em streaming | ✅ | `crates/server/src/lib.rs:259-300` |
| | Compressão das respostas dinâmicas do SSR | ❌ | não existe camada de compressão. O `tower-http` está no `crates/server/Cargo.toml` mas nenhum arquivo `.rs` o usa |
| | ETag/304, `Range` | ❌ | não há nenhuma ocorrência em `crates/` |
| | HTTP/2 e TLS | ❌, de propósito: terminam no proxy | ADR-0012, "Consequências" |
| **Estáticos** | Arquivos em memória, pré-comprimidos (brotli q11 + gzip), negociação por `Accept-Encoding`, `immutable` em `/assets` | ✅ | `crates/server/src/lib.rs:186-212`, `crates/bundle/src/lib.rs:238-275,372` |
| **Deploy** | Executável único: o app vai anexado ao binário, com um trailer `RRAPP001` | ✅ | `crates/bundle/src/lib.rs:20-155`, `crates/cli/src/main.rs:136-139` |
| | `oxact start --dist` | ✅ | `crates/server/src/prod.rs:40-58` |
| | Build sem Node (Rolldown e Oxc embutidos), atrás de `--features native` | 🧪 | `crates/native-build/*`, `crates/cli/src/main.rs:211-226` |
| | Binários no npm (linux x64/arm64, macOS arm64) e `create-oxact` | ✅, ainda não publicados | `npm/cli-*`, `packages/cli`, `packages/create-oxact` |
| **Rotas** | Convenções `page`, `page.server`, `layout`, `loading`, `error` e `not-found` | ✅ | `packages/vite/src/routes.ts:12` |
| | Segmentos `[id]`, `[...x]`, `[[...x]]`, grupos `(x)` e pastas privadas `_x` | ✅, mas com o bug A.2-4 | `packages/vite/src/routes.ts:43-53,98-104` |
| | `route.ts`, `template`, `default`, `global-error`, `@slot` e `(.)` | ❌ | ausentes do regex `ROUTE_FILE` (`routes.ts:12`) |
| | Match com `Map` para rotas estáticas | ✅ | `packages/router/src/match.ts:177-218` |
| | Navegação no cliente: `Link`, `useRouter`, prefetch, histórico, rolagem | ✅ | `packages/client/src/start.tsx:143-189`, `packages/router/src/link.tsx:46` |
| | `notFound()` e `redirect()` com 404 e 3xx reais, inclusive dentro de `loading` | ✅ | `packages/server/src/index.tsx:586-632` |
| | `error.tsx` | ⚠️ só no navegador | `packages/router/src/tree.tsx:99-104,159`. No servidor, o erro vira 500 com um `ErrorDocument` fixo em pt-BR (`index.tsx:483-496`) |
| | `metadata` | ⚠️ só `title` e `description`, estáticos | `packages/router/src/tree.tsx:18-33` |
| | `export const hydrate = false` (página sem JS) | ✅ | `packages/server/src/index.tsx:561-565` |
| **Dados** | Loader em `page.server.ts`: recebe `params`, `searchParams`, `url` e `session` | ✅ | `packages/server/src/index.tsx:263-272` |
| | Loader e página leem headers e cookies da requisição | ❌ | `RenderInput` só tem `url`, `bootstrap_modules` e `session` (`crates/server/src/lib.rs:234-238`) |
| | `GET /_oxact/data` para a navegação no cliente | ✅ | `crates/server/src/actions.rs:282-329` |
| | `db` com sqlx para Postgres, SQLite e MySQL; tipos inferidos; `db.transaction` | ✅ (MySQL sem teste) | `crates/db/src/{postgres,sqlite,mysql}.rs`, `crates/runtime/src/data.rs`, `packages/server/src/db.ts:124-130` |
| | Drizzle e Kysely | ✅ | `packages/server/src/{drizzle,kysely}.ts` |
| **Cache** | Cache compartilhado (moka, 256 MiB): `get`, `set`, `wrap` e tags | ✅ | `crates/runtime/src/cache.rs`, `crates/runtime/src/lib.rs:270`, `packages/server/src/cache.ts` |
| | ISR: HIT/STALE/MISS, uma só regeneração em segundo plano, coalescência, `revalidateTag` e `revalidatePath` | ✅ | `crates/server/src/isr.rs`, `packages/server/src/index.tsx:609-617` |
| | `<Cached>`: HTML de um trecho guardado no Rust, funciona com sessão | ✅ | `packages/router/src/fragment.tsx`, `packages/server/src/index.tsx:439-454` |
| | Cache entre réplicas (Redis) | ❌ | `docs/ROADMAP.md:82,163` |
| **Actions e segurança** | `"use server"` vira stub no cliente | ✅ | `packages/vite/src/use-server.ts`, `packages/client/src/actions.ts` |
| | Checagens em Rust antes do JS, nesta ordem: limite de payload, CSRF, action conhecida, sessão e policy, rate limit, JSON Schema | ✅ | `crates/server/src/actions.rs:124-218`, `crates/security/src/*` |
| | Sessão em cookie com HMAC, `HttpOnly`, `SameSite=Lax`, TTL de 7 dias; `useSession()` | ✅ | `crates/security/src/session.rs`, `crates/server/src/lib.rs:108-113` |
| | Argon2id nativo | ✅ | `crates/security/src/password.rs`, `crates/runtime/src/ops.rs:198-206` |
| | Upload de arquivo em action | ❌ | o `File` é descartado em `packages/client/src/actions.ts:25`; as actions só aceitam JSON |
| | Action sem JS no navegador (progressive enhancement) | ❌ | o stub usa `fetch` |
| | Headers de segurança (CSP com nonce, HSTS, nosniff, frame-ancestors) | ❌ | nenhuma ocorrência no código, e a allowlist (`ops.rs:129`) nem deixa o app defini-los |
| **Dev** | Vite como processo filho; SSR no V8 com o module runner; reavalia só o que mudou | ✅ | `crates/server/src/dev.rs`, `crates/runtime/src/dev.rs`, `crates/runtime/js/dev_runner.js`, `packages/vite/src/index.ts:199-230` |
| | CSS no SSR em dev, pelo grafo de módulos do Vite | ✅, mas com CSS duplicado (A.2-3) | `packages/vite/src/index.ts:271-288` |
| | `public/` em dev | ❌ (A.2-2) | `crates/server/src/dev.rs:410-411` |
| **Config** | `oxact.config.ts` | ❌: prometido, mas não existe | Prometido em `docs/ARCHITECTURE.md:15` e no ADR-0006:59. Q11 continua aberta. Hoje só existem flags e variáveis de ambiente (`crates/cli/src/main.rs:84-111`) |
| **Qualidade** | Testes Rust de runtime, servidor, segurança (proptest), banco e snapshot | ✅ | `crates/*/tests`, `#[cfg(test)]` em `prod.rs`, `csrf.rs`, `rate.rs`, `cache.rs` |
| | Smoke tests no navegador com um cliente CDP próprio (não é Playwright) | ✅ | `tests/smoke/*.mjs` |
| | CI e release | ✅, mas nunca rodou num runner (sem remoto até pouco tempo) | `.github/workflows/{ci,release}.yml` |
| | Benchmark com orçamento | ✅ | `benchmarks/`, `docs/BENCHMARKS.md`, `ci.yml:93-108` |
| **Site** | Docs pt-BR e en, publicadas no Cloudflare Workers | ✅ | `site/` |

### A.2 Bugs suspeitos: veredito

| # | Suspeita | Veredito | Evidência | Correção (esforço) |
|---|---|---|---|---|
| 1 | O rate limit por IP ignora `X-Forwarded-For` atrás de proxy | **Confirmado**, e grave | `crates/server/src/actions.rs:174` usa `peer.ip()` do `ConnectInfo`, que é o socket TCP (`crates/server/src/http.rs:110`). Nenhum arquivo lê `X-Forwarded-For`, `Forwarded` ou `X-Real-IP`. O guia de deploy e o ADR-0012 mandam terminar o TLS num proxy. Atrás dele, **todos os usuários dividem uma cota só**: 60 por minuto por action para o site inteiro, que é o padrão em `packages/server/src/actions.ts:48`. Um único cliente abusivo derruba as actions de todo mundo | `--trusted-proxies <CIDR,...>`: ler o XFF da direita para a esquerda até o primeiro IP fora da lista; opcionalmente aceitar o PROXY protocol v2. Usar o mesmo IP em logs e no futuro middleware. **P** |
| 2 | `public/` não é servido no `oxact dev` | **Confirmado** (reproduzido) | Num app de teste com `public/robots.txt`, o dev responde 404 em `/robots.txt`. Causa: em dev, `static_files` fica vazio (`crates/server/src/dev.rs:410-411`), e a requisição cai no SSR e vira not-found. A limitação está documentada no site (`site/src/docs/estilos.md:126-129`), mas não em `docs/guia/` | No dev, carregar `public/` em memória com recarga quando um arquivo muda, ou repassar ao Vite os caminhos que existem em `public/`. **P** |
| 3 | O Tailwind CSS não funciona no dev | **Descartado** como "não funciona". Há um problema real, só que menor | Testei com `tailwindcss` 4.3.5, `@tailwindcss/vite` e `@import "tailwindcss"`. O HTML do SSR traz `<link href=".../app/globals.css?direct">` já compilado (a classe `bg-red-500` aparece no CSS). O problema: um **segundo `<link>` para `tailwindcss/index.css?direct`**, com o mesmo conteúdo de 5,4 KB. Isso acontece porque `collectCss` (`packages/vite/src/index.ts:276-282`) percorre `importedModules` dentro do CSS e trata como folha cada `.css` importado. O site também documenta "links para os outros `.css` do projeto" (`site/src/docs/estilos.md:84-87`). O Tailwind não roda no `--native` (documentado). Não existe teste automatizado com Tailwind, mas `docs/COMPATIBILITY.md` o marca como ✅ | Em `collectCss`, não descer para os imports de um módulo CSS (o próprio CSS já os inclui). Adicionar ao CI um smoke test com Tailwind. **P** |
| 4 | Conflito entre `docs/page.tsx` e `docs/[[...slug]]/page.tsx` | **Confirmado** (reproduzido com `scanApp` e `matchRoute`) | Ordem gerada: `['/docs/[[...slug]]', '/docs', '/']`. `/docs` cai no catch-all, e `docs/page.tsx` fica **inalcançável, sem erro nem aviso**. Há duas causas. (a) `compareRoutes` (`packages/vite/src/routes.ts:67-76`) dá -1 ao segmento ausente e 0 ao catch-all opcional, então o opcional vence. (b) A detecção de conflito (`routes.ts:108-113`) compara as chaves `/docs` e `/docs/[]]`: o regex `\[[^\]]+\]` não normaliza `[[...x]]` e não sabe que o opcional também casa o pai. O Next falha o build nesse caso. A pontuação em `crates/native-build/src/routes.rs:45-52` é a mesma | Erro de build: "`/docs` tem a mesma especificidade que o catch-all opcional `/docs/[[...slug]]`". Corrigir o regex e adicionar teste de paridade com o `native-build`. **P** |
| 5 | O erro `payload_too_large` nunca chega ao cliente | **Confirmado** | O limite vem do `DefaultBodyLimit` do axum (`crates/server/src/lib.rs:120-123`). Quando estoura, o extrator `Bytes` responde 413 com o texto do axum, nunca o JSON `{code:"payload_too_large"}`. O cliente falha no `response.json()` e lança `ActionError` com código `internal` e a mensagem "resposta inválida (413)" (`packages/client/src/actions.ts:53-57`). O tipo `ActionErrorCode` lista o código (`packages/router/src/action-error.ts:9`), mas `status_for` não o mapeia (`actions.rs:112-122`). O teste `payload_limit` (`prod.rs:461-469`) só confere o status | Receber `Result<Bytes, BytesRejection>` no handler e devolver `error(413, "payload_too_large", …)`. Fazer o teste conferir o código. **P** |
| 6 | `docs/ARCHITECTURE.md` desatualizado | **Confirmado** | Ver A.3 | Revisar o documento. **P** |

### A.3 O que a documentação promete e o código não faz (e vice-versa)

| Documento | Promessa | Realidade |
|---|---|---|
| `docs/ARCHITECTURE.md:130` | Cache distribuído `fred` (Redis), status "A" | Não está em nenhum `Cargo.toml`. O próprio ROADMAP (`:82,163`) diz "pendente" |
| `ARCHITECTURE.md:137` | `opentelemetry` e `opentelemetry-otlp`, status "A" | Não existem. O ROADMAP (`:168`) põe em "depois da v0" |
| `ARCHITECTURE.md:112` | Assets embutidos com `rust-embed` | Trailer próprio em `crates/bundle/src/lib.rs:20-155` |
| `ARCHITECTURE.md:145-146` | `notify` para watch e WebSocket do axum para falar com o navegador e o Vite | Nenhum dos dois. O Vite cuida do watch e do WebSocket de HMR. O Rust fala com o Vite por HTTP POST (`/__oxact/invoke`) |
| `ARCHITECTURE.md:107` | Middlewares com `tower-http` | É dependência, mas não é usada. Também não existe middleware de aplicação |
| `ARCHITECTURE.md:158,165-173` | Biome, nextest, insta, cargo-fuzz, divan, Vitest, Playwright, cargo-deny, cargo-machete, mold, cargo-dist e distroless, todos "A" | Só `proptest` existe. Os testes TS usam `node --test`, e o E2E usa um cliente CDP próprio (`tests/smoke/cdp.mjs`). O CI não roda deny nem machete. A release não usa cargo-dist. O distroless só aparece como exemplo no guia. O fuzzing, segundo o ROADMAP (`:60`), ficou para depois |
| `ARCHITECTURE.md:65` e ADR-0006:27 | "dados, cache, rede e segredos **somente via `ctx`**" (`ctx.db`, `ctx.cache`, `ctx.fetch`) | `ActionContext` só tem `session` (`packages/server/src/actions.ts:40-42`). `db` e `cache` são módulos importados (`@oxact/server/db`, `/cache`), e o `fetch` é global |
| `ARCHITECTURE.md:58-66` | O diagrama põe a sessão antes do CSRF | O código checa CSRF primeiro (`actions.rs:131-171`). O guia (`docs/guia/actions-e-seguranca.md:35-43`) acerta a ordem |
| `ARCHITECTURE.md:176-197` | Estrutura do repositório | Faltam `crates/native-build`, `scripts/`, `tests/` e `site/` |
| `ARCHITECTURE.md:15` e ADR-0006:59 | Config em `oxact.config.ts` | Não existe |
| `docs/COMPATIBILITY.md` | Tailwind v4 ✅ | Funciona, mas sem teste e com CSS duplicado no dev (A.2-3) |
| `docs/guia/actions-e-seguranca.md:37` | "Limite de payload (1 MiB) → 413" | O status confere, mas o corpo não é o JSON de erro (A.2-5) |
| `docs/guia/rotas.md` | Rotas `[[...slug]]` | Não avisa que um catch-all opcional sombreia a página do pai (A.2-4) |
| `docs/guia/` | Nada sobre `public/` no dev | A limitação só aparece no site (`site/src/docs/estilos.md:126`) |
| ROADMAP, Fase 1 | "CI escrito; ainda não rodou num runner real porque o repositório não tem remoto" | Hoje existe `origin` (`github.com/rafagouveia/oxact`). Falta conferir se o CI já rodou |

### A.4 Outros achados (não estavam na lista)

| Achado | Onde | Impacto | Esforço |
|---|---|---|---|
| **HTML dinâmico sai sem compressão**: só os estáticos e as páginas ISR são comprimidos | `crates/server/src/lib.rs:290-307` | Desempenho real em rede, não no benchmark local. Uma página pesada de 300 linhas viaja crua. Hoje depende do proxy comprimir | P/M |
| `stale-while-revalidate` sem valor | `packages/server/src/index.tsx:616` | A RFC 5861 exige `=segundos`. CDNs ignoram a diretiva | P |
| **A chave do ISR inclui a query string** | `crates/runtime/src/cache.rs:83-85` | Quem manda `?a=1`, `?a=2`… enche o cache, que tem 50 mil URLs (`isr.rs:48`) e 256 MiB, e expulsa as páginas legítimas. Cada expulsão ainda percorre o índice de tags inteiro sob lock (`cache.rs:100-107`) | P (allowlist de query por rota) |
| Sessão só assinada: sem revogação, sem renovação deslizante, sem rotação de chave | `crates/security/src/session.rs`, `crates/server/src/lib.rs:112` | Um cookie roubado vale 7 dias. Os dados da sessão podem ser lidos pelo usuário (está documentado) | M |
| Textos e `lang` fixos em pt-BR no 404 e no 500 do framework | `packages/router/src/tree.tsx:6-13`, `packages/server/src/index.tsx:485-492` | Adoção internacional | P |
| Cache e `revalidateTag` valem só dentro de um processo | `crates/runtime/src/cache.rs` | Com várias réplicas, uma invalidação não chega às outras | M (Redis ou pub/sub) |
| O dev roda com um isolate só e faz um POST ao Vite em cada SSR | `crates/server/src/dev.rs:384-397`, `docs/OPEN-QUESTIONS.md:19-21` | Já é conhecido. Aceitável | — |
| Sem ETag nem 304 | `crates/bundle`, `isr.rs` | Os arquivos de `public/` e as páginas ISR são baixados inteiros toda vez | P |
| O benchmark compara o SSR do oxact com o Next fazendo RSC (Flight + HTML) | `docs/BENCHMARKS.md` | É justo para medir o custo do framework, mas convém dizer isso explicitamente. Quem estiver migrando vai perguntar | P (texto) |

---

## B. Matriz de lacunas: Next.js 16.4 e Vinext 1.0 contra o oxact

Legenda de status: ✅ tem · ◐ parcial · ❌ não tem · ⊘ não faz sentido para nós.
Impacto: **D** = desempenho, **X** = DX, **A** = adoção (o peso para trocar o Next).
Esforço: P = dias, M = 1 a 3 semanas, G = mais de um mês.

### B.1 Next.js 16.x

| Recurso (versão no Next) | oxact | Impacto | Esforço | Como faríamos na arquitetura Rust + V8 |
|---|---|---|---|---|
| **React Server Components** (base do App Router) | ❌ (Q2 em aberto) | **A muito alto**; D (menos JS no cliente) | **G** | Usar `@vitejs/plugin-rsc`, que já é a base do Vinext, do React Router e do Waku. Rodar dois ambientes: um isolate (ou contexto) com a condição `react-server`, que gera o Flight, e o SSR atual consumindo esse Flight. O stream de Flight passa por uma op Rust, que pode guardá-lo em cache como o HTML. O SSR atual continua como caminho rápido opt-in para páginas sem RSC. Exige ADR e um spike para medir o custo no V8 |
| Server Actions | ✅, com segurança melhor (schema e policy obrigatórios, rate limit e CSRF em Rust) | A | — | O Next criptografa IDs e closures (`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`) e tem `allowedOrigins`. Nós não temos closures, então não precisamos disso. Falta `allowedOrigins` (proxy que reescreve o `Host`) |
| Upload em actions (FormData com File) | ❌ | A | M | multipart em Rust (`multer`), com limite por action, streaming para disco temporário ou para um `Blob` no V8 |
| Progressive enhancement (form sem JS) | ❌ | A, X | M | POST de formulário (`application/x-www-form-urlencoded`) na própria URL, com campo `$ACTION_ID`; o Rust valida e responde com 303 ou re-render |
| **Cache Components / PPR** (16.0; recomendado na 16.4; padrão no 17) | ◐ `<Cached>` e ISR | **D alto**, A | G | **PPR nativo**: o shell pré-renderizado (até o primeiro Suspense) fica no cache do Rust e sai no primeiro byte, enquanto o isolate retoma só os buracos. Usa `prerender` (`react-dom/static`) e `resume` (`react-dom/server`). Nenhum JS roda antes do shell |
| `"use cache"`, `cacheLife`, `cacheTag` | ◐ `cache.wrap` e tags | X, A | M | Transform no plugin (Vite e Oxc) que envolve a função em `cache.wrap(chave(args, closure))`; perfis de `cacheLife` como presets de TTL e SWR |
| `revalidateTag(tag, perfil)`, `updateTag`, `refresh` | ◐ temos `revalidateTag`, `revalidatePath` e refresh automático após a action | X | P | Aceitar um perfil SWR em `revalidateTag`. `updateTag` com read-your-writes vem quase de graça, porque o refresh pós-action já relê os dados |
| ISR | ✅ (130 mil req/s em HIT) | D | — | Falta: persistir entre restarts e réplicas; promoção de URL não pré-renderizada (16.3) |
| SSG, `output: 'export'`, `generateStaticParams` | ❌ | A, D | M | `oxact build --static`: o snapshot renderiza as rotas listadas e grava o HTML. Opção extra, **embutir o HTML pré-renderizado no próprio executável**, para servir como ISR já quente no boot |
| `next/image` | ❌ | **D (LCP)**, A | M | `/_oxact/image` em Rust (`image`, `fast_image_resize`, encoder WebP/AVIF), cache em moka ou disco, componente `<Image>` com `srcset` e `sizes`. **Sem sharp nem binários nativos de npm** |
| `next/font` | ❌ | D (CLS), A | M | Plugin Vite que baixa e hospeda as fontes no build e gera `@font-face` com `size-adjust`, mais `preload` por rota |
| `next/script` | ❌ (o `<script>` do React 19 já cobre boa parte) | A | P | Componente `<Script strategy>` simples |
| **`proxy.ts`** (antigo middleware, só Node na 16) | ❌ | **A alto** (auth, i18n, rewrites) | M | `app/proxy.ts` rodando no isolate antes do SSR (`Request` → `Response \| next() \| rewrite \| redirect`). Mais um nível **declarativo em Rust**, sem JS (`redirects`, `rewrites`, `headers` na config), com custo zero no caminho quente |
| **Route handlers** (`route.ts`) | ❌ | **A muito alto** (webhooks, APIs, OAuth, SSE) | M | Incluir `route` em `ROUTE_FILE`. O Rust repassa `Request` ao isolate (o `deno_fetch` já tem `Request` e `Response`) e transmite a `Response` em stream. Body limit, rate limit e CSRF opt-in ficam no Rust. Cookies saem por uma API controlada |
| `headers()`, `cookies()`, `connection()` | ❌ (só `session`) | **A alto** | P | Passar headers e cookies (filtrados) no `RenderInput`. A página que lê esses dados é marcada como dinâmica, fora do ISR |
| Parallel e intercepting routes (`@slot`, `(.)`) | ❌ | A médio (modais) | G | Árvore de rotas com slots no plugin e no router; o `default.tsx` é obrigatório (regra da 16) |
| Metadata completa (`generateMetadata`, OG, canonical, icons, template) | ◐ (só title e description estáticos) | A, SEO | P/M | Estender `MetadataTags` (`tree.tsx:25`), aceitar `generateMetadata` no `page.server.ts` e fazer merge por nível |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | ❌ (só `public/`) | A, SEO | P | Rotas especiais geradas pelo plugin e guardadas no cache do Rust |
| OG image (`ImageResponse`) | ❌ | A | M | satori (JS ou WASM) no V8 e **resvg nativo em Rust** para gerar o PNG, com cache por URL |
| `forbidden()`, `unauthorized()` (ainda experimentais no Next) | ◐ (policy só nas actions) | A, X | P | Policy também por rota ou layout, checada no Rust antes do render: 401/403 sem rodar JS |
| `<Form>` (`next/form`) | ❌ | X | P | Junto com o progressive enhancement |
| i18n (o Next não roteia; tem `next/root-params`) | ❌ | A | P/M | Depende de `headers()`. Negociação de `Accept-Language` em Rust e um parâmetro de raiz `[lang]` |
| `after()` | ❌ | X | P | `after(fn)` mantém a tarefa viva depois do `end` da resposta, com orçamento de CPU e tempo do Rust |
| `instrumentation.ts` e OpenTelemetry | ❌ | X, A (produção) | M | Spans em Rust (`tracing` + OTLP) para requisição, render, action, banco e cache, **sem `AsyncLocalStorage` no JS**. `instrumentation.ts` fica opcional para spans do app |
| Turbopack e cache de build em disco (16.1 no dev, 16.3 no build) | ◐ Vite 8 e Rolldown (~1 s), `--native` 0,5 s; sem cache persistente | X | M | Cache em disco do Rolldown nativo, por hash de módulo. Medir antes com um app grande (não existe benchmark de build com 500 rotas) |
| Build Adapters API (estável na 16.2) | ⊘ / ◐ | A | P | Nosso adapter é o binário. Bastam guias e receitas: Docker distroless, Fly, Cloud Run, systemd, Kamal |
| Edge runtime | ⊘ | — | — | Nossa compatibilidade com as APIs Web (ADR-0007) já cobre bibliotecas no padrão Workers |
| Typed routes (`PageProps<'/rota'>`, `href` tipado) | ❌ | X | P | O plugin gera um `.d.ts` com a união das rotas e dos parâmetros |
| DevTools MCP (16.0, ampliado na 16.1-16.3) e `AGENTS.md` | ❌ | X, A (em 2026 conta muito) | P/M | Endpoint MCP no `oxact dev`: rotas, erros de SSR com stack, logs, estatísticas de cache e ISR, tempo de render por rota. O Rust já tem tudo isso |
| React Compiler (estável opt-in; versão Rust experimental na 16.3) | ◐ deve funcionar via `@vitejs/plugin-react` e Babel, sem teste | D (cliente), X | P | Documentar, adicionar teste e incluir no `--native` mais tarde |
| View Transitions (React 19.3), `transitionTypes` no Link (16.2) | ◐ a navegação já usa `startTransition` (`start.tsx:144`) | X | P | Testar `<ViewTransition>` e adicionar `transitionTypes` ao `Link` |
| `<Activity>`, `useEffectEvent` (React 19.2) | ✅ vêm com o React 19.3.1 (sem teste específico) | — | — | — |
| `catchError`/`retry` e `global-error` (16.3) | ◐ (`error.tsx` só no navegador) | X | P/M | `global-error.tsx` customizável e o 500 do SSR renderizado com o `error.tsx` mais próximo |
| Draft mode / preview | ❌ | A (quem usa CMS) | P | Cookie de preview assinado pelo Rust que desliga o ISR |
| Pages Router | ⊘ | — | — | — |

### B.2 Vinext (Cloudflare, 1.0 em 2026-09-28)

| Recurso | oxact | Impacto | Esforço | Observação |
|---|---|---|---|---|
| Reimplementar a API do Next sobre o Vite (mais de 99% dos recursos mais usados) | ❌ (API própria e parecida) | **A muito alto** | G | Não vale perseguir 99%. O custo-benefício está numa **camada `next/*` de compatibilidade** com o que mais aparece em código (`next/link`, `next/navigation`, `next/headers`, `next/image`, `next/font`), um **codemod** e um guia de migração |
| RSC via `@vitejs/plugin-rsc` | ❌ | A | G | Mesmo caminho da B.1. Usar o plugin que o ecossistema adotou |
| **Traffic-aware pre-rendering** (`deploy --warm-cache`: pré-renderiza as páginas mais acessadas segundo o analytics da zona) | ❌ | D (cold start do cache) | P/M | **Faríamos sem CDN**: o próprio binário conta hits por rota e grava os top N (`warm.json`). No boot ou no build, renderiza essas páginas no ISR, ou embute o HTML no executável. Não depende de analytics de terceiros |
| Deploy em Workers | ⊘ | — | — | Vai contra a tese do binário único. Nosso alvo é VM ou contêiner |
| Cache plugável (KV, R2, Workers Cache) | ◐ (moka local) | D, A | M | Trait `CacheStore` em Rust com moka, Redis (`fred`) e disco |
| Multiplataforma via Nitro | ⊘ | — | — | O binário roda em qualquer Linux. Falta Windows e macOS x64 (Q10) |
| Benchmarks de build (4,4× mais rápido que o Next 16.1) e bundle 57% menor | ◐ já usamos Vite 8 e Rolldown; JS inicial de 58,9 KB em brotli | X | — | Publicar um benchmark de build comparável, com um app de 33 rotas |
| OTel e Sentry | ❌ | A | M | Ver B.1 |
| Imagem e fonte só em runtime (limitação do Vinext) | ❌ | — | — | Aqui podemos **superar** o Vinext: otimização de imagem nativa no binário |

### B.3 Concorrentes (o que virou expectativa)

| Expectativa | Quem oferece | oxact |
|---|---|---|
| RSC sobre Vite (`@vitejs/plugin-rsc`) | Vinext, React Router 8 (experimental), Waku | ❌ |
| Server functions tipadas com validação | TanStack Start 1.0 | ✅ actions com Zod e Standard Schema (melhor: validação em Rust) |
| Modo SPA e prerender por rota | React Router, TanStack | ◐ (`hydrate = false` é o oposto; não há SPA nem prerender) |
| CSP API | Astro 6 | ❌ |
| Fonts API | Astro 6 | ❌ |

---

## C. Vantagens que só a arquitetura Rust + V8 embutido permite

| Vantagem | Status | Onde, ou como faríamos |
|---|---|---|
| Snapshot do V8 (React e app já avaliados): 4 isolates em 12 ms, primeira resposta em 72-90 ms contra 477-655 ms do Next | ✅ explorada | `crates/runtime` (`create_snapshot`), `crates/server/src/prod.rs:65` |
| HTTP na mesma thread do isolate, sem troca de thread (render de 24 µs em vez de 47 µs) | ✅ | ADR-0012, `crates/server/src/inline_http.rs` |
| **Cache de HTML em Rust antes do JS** (ISR com 130 mil req/s, já comprimido) | ✅ | `crates/server/src/isr.rs` |
| Cache de fragmento que funciona com sessão (`<Cached>`) | ✅ (o Next não tem equivalente direto) | `packages/router/src/fragment.tsx` |
| **Segurança antes do JS**: CSRF, schema, policy e rate limit | ✅ (falta o proxy confiável, A.2-1) | `crates/security`, `crates/server/src/actions.rs` |
| Binário único: app, snapshot e assets comprimidos num arquivo, sem `node_modules` | ✅ | `crates/bundle` |
| Isolates com limite de CPU, heap e tempo, recriados quando falham | ✅ | `crates/runtime/src/lib.rs:54-77` |
| Drivers de banco em Rust (sqlx) e Argon2 nativo, sem módulos nativos de npm | ✅ | `crates/db`, `crates/security/src/password.rs` |
| `fetch` com allowlist (capabilities) | ✅ | `crates/runtime/js/bootstrap.js:68-80` |
| Build sem Node (crates Rolldown e Oxc) | 🧪 | `crates/native-build` |
| Memória: 0,45 GB contra 3,2 GB do Next com 8 threads | ✅ | `docs/BENCHMARKS.md` |
| **Compressão dinâmica em streaming** (brotli ou zstd em nível baixo, com flush a cada pedaço) | 🟡 na mesa | Camada no `stream_body` (`crates/server/src/lib.rs:323`). Fácil e com ganho real em rede |
| **103 Early Hints e preload antes do JS**: o Rust conhece o CSS e os módulos da rota antes de chamar o V8 | 🟡 na mesa | Exportar no build o manifest por rota para o Rust. O hyper 1 não envia respostas 1xx no servidor, então as opções são um header `Link` (Cloudflare e outros CDNs convertem em 103) ou um patch ou fork no caminho HTTP |
| **PPR nativo**: shell do cache do Rust no primeiro byte e os buracos retomados no V8 | 🟡 na mesa | B.1 (Cache Components) |
| HTML pré-renderizado embutido no executável e pré-aquecimento pelo tráfego do próprio servidor | 🟡 na mesa | B.2 (traffic-aware) |
| Imagem e OG nativos (`image`, `resvg`), sem sharp nem satori nativo | 🟡 na mesa | B.1 |
| OpenTelemetry de custo baixo, gerado no Rust, sem `AsyncLocalStorage` | 🟡 na mesa | B.1 |
| CSP com nonce por requisição, gerado pelo Rust e passado ao `nonce` do React | 🟡 na mesa | `RenderInput` e `renderToPipeableStream({ nonce })` |
| WAF leve e rate limit em **todas** as rotas (não só nas actions), bloqueio de bots, limite de query no ISR | 🟡 na mesa | Camada no `serve_page` (`crates/server/src/lib.rs:176`) |
| ETag forte calculado no build (hash do conteúdo) e 304 em Rust | 🟡 na mesa | `crates/bundle` e `isr.rs` |
| **App e banco num arquivo**: SQLite embutido (já compilado com `sqlite-bundled`) | ◐ funciona hoje | `crates/db/src/sqlite.rs`. Na mesa: replicação contínua no estilo Litestream, migrations embutidas no binário e cache de consultas em Rust |
| WebSocket e SSE nativos no Rust (os route handlers do Next não fazem WebSocket) | 🟡 na mesa | Rota `ws.ts` com handler no isolate e conexões mantidas pelo Rust |
| Tarefas agendadas (cron) e filas internas chamando o isolate | 🟡 na mesa | O Next não tem. Um scheduler `tokio` chama um `invoke` |
| Restart sem downtime: `SO_REUSEPORT` com a instância nova subindo do snapshot em cerca de 100 ms | 🟡 na mesa | Já usamos `SO_REUSEPORT` (`inline_http.rs:206`). Falta um sinal de handoff |
| Multi-tenant: um isolate e um orçamento por tenant | 🟡 na mesa | O pool já tem limites por isolate |
| MCP de dev nativo (rotas, render, cache) | 🟡 na mesa | B.1 |

---

## D. Priorização: roadmap em 3 ondas

O critério é o que mais pesa para alguém trocar o Next. Desempenho já é o nosso ponto forte. O que falta é ter de onde partir: hoje um app Next real não consegue nem ser portado, porque não temos `route.ts`, `headers()`/`cookies()` nem middleware.

### Onda 1: agora (2 a 4 semanas). Corrigir e destravar a migração

1. **Corrigir os bugs confirmados** (todos de esforço P): proxy confiável e XFF no rate limit (A.2-1, segurança em produção); `payload_too_large` (A.2-5); conflito de rotas com erro no build (A.2-4); `public/` no dev (A.2-2); CSS duplicado no dev (A.2-3); `stale-while-revalidate` sem valor; allowlist de query no ISR.
2. **Compressão dinâmica em streaming** no Rust. É o maior ganho de desempenho em rede real com o menor custo.
3. **`headers()`/`cookies()`** no loader e na página. Destrava i18n, A/B e auth de terceiros.
4. **Route handlers (`route.ts`)** com `Request`/`Response`. Sem isso não existem webhooks, OAuth nem APIs, e isso trava a adoção.
5. **`proxy.ts` mínimo** e redirects, rewrites e headers declarativos em Rust.
6. **Metadata completa**, `sitemap.ts`/`robots.ts` e headers de segurança com CSP por nonce. É SEO e checklist de produção.
7. **Atualizar `ARCHITECTURE.md`**, adicionar ao CI um teste com Tailwind e **decidir a Q2 (RSC) num ADR**, com um spike que meça o custo do Flight no V8.

### Onda 2: próximo (1 a 3 meses). Paridade no que todo app Next usa

1. **RSC via `@vitejs/plugin-rsc`**, mantendo o SSR atual como caminho rápido. É o maior bloqueio de compatibilidade com o ecossistema: bibliotecas com `"use client"`, padrões de dados e a expectativa criada pelo Vinext e pelo React Router.
2. **`<Image>` nativo** (Rust, sem sharp) e **fontes self-hosted**. Ganhos de LCP e CLS que quem migra percebe logo.
3. **SSG, `generateStaticParams`** e HTML pré-renderizado embutido no binário.
4. **OpenTelemetry nativo**, `after()`, cache distribuído (Redis, com trait `CacheStore`) e propagação de `revalidateTag` entre réplicas.
5. Upload multipart, progressive enhancement das actions e `<Form>`.
6. Typed routes e **MCP do dev**: DX e o uso por agentes, que pesa muito em 2026.

### Onda 3: depois. Ir além do Next

1. **PPR nativo** (shell no cache do Rust, buracos com `resume`) e a diretiva `"use cache"`. É onde o Rust pode superar o Next em TTFB de páginas dinâmicas.
2. **Pré-aquecimento guiado pelo tráfego** do próprio binário, a nossa versão do TPR do Vinext, sem depender de CDN.
3. Parallel e intercepting routes, i18n com root params e draft mode.
4. Camada `next/*` de compatibilidade e codemod de migração.
5. 103 Early Hints, ETag/304, WebSocket/SSE e cron nativos.
6. Build 100% sem Node (dev com HMR e Tailwind no Rolldown; ADR-0010 e Q12), Windows e macOS x64.

**Por que nessa ordem:** a Onda 1 é barata e tira os bloqueios que impedem portar *qualquer* app real. Ela inclui um bug de segurança e operação que pode derrubar as actions em produção (o rate limit atrás de proxy). A Onda 2 é cara (RSC), mas sem ela a migração vira reescrita, e o mercado já espera RSC sobre Vite. A Onda 3 transforma a arquitetura em vantagem que o Node não alcança fácil (PPR em Rust, warm cache, imagem nativa), e não apenas em paridade.

---

## Fontes externas (pesquisa na web em 2026-11-21)

- Next.js 16: https://nextjs.org/blog/next-16 · 16.1: https://nextjs.org/blog/next-16-1 · 16.2: https://nextjs.org/blog/next-16-2 · 16.3: https://nextjs.org/blog/next-16-3 · 16.4: https://nextjs.org/blog/next-16-4 · aviso de segurança de nov/2026: https://nextjs.org/blog/november-2026-security-release
- Adapters: https://nextjs.org/blog/nextjs-across-platforms · `proxy.ts`: https://nextjs.org/docs/app/api-reference/file-conventions/proxy · `use cache`: https://nextjs.org/docs/app/api-reference/directives/use-cache · segurança das actions: https://nextjs.org/docs/app/guides/data-security
- Vinext: https://blog.cloudflare.com/vinext · 1.0: https://blog.cloudflare.com/vinext-nextjs-on-vite/ · https://github.com/cloudflare/vinext
- React Router RSC: https://reactrouter.com/how-to/react-server-components · TanStack Start 1.0: https://tanstack.com/blog/tanstack-start-1-0 · Waku RC: https://waku.gg/blog/waku-v1-rc · Astro 6: https://astro.build/blog/astro-6

Não confirmados na pesquisa: mudanças de `next/font` e `next/script` na 16.x; o status atual de `after()`, `instrumentation.ts` e `<Form>` (que vem da memória, como estáveis desde a 15); o futuro do Edge runtime em route handlers (a documentação do Next se contradiz); a versão do Vinext no npm.
