# Roadmap

Ordem de execução. Cada fase termina com testes e com os números do
[ADR-0005](adr/0005-performance-como-requisito-verificavel.md) atualizados.
O que já existe está marcado ✅.

## Fase 0 — Prova de conceito ✅

- ✅ React 19 com SSR em streaming no V8 embutido, servido pelo axum.
- ✅ Hidratação no navegador.
- ✅ `oxact dev`: HMR com Fast Refresh e SSR em dev no mesmo V8.

## Fase 1 — Medir ✅

- ✅ Benchmark reproduzível em `benchmarks/` (`run.sh` + gerador de carga
  próprio), contra Next.js com a mesma página.
- ✅ CI no GitHub Actions: `rustfmt`, `clippy -D warnings`, testes, smoke tests
  de hidratação e HMR, benchmark com orçamento. *(Escrito; ainda não rodou num
  runner real porque o repositório não tem remoto.)*

## Fase 2 — Robustez do runtime ✅

- ✅ Despacho para o isolate menos carregado.
- ✅ Backpressure no streaming (buffer limitado por renderização).
- ✅ Abortar a renderização quando o cliente desconecta ou o tempo esgota.
- ✅ Watchdog de CPU e limite de heap; isolate interrompido é recriado.
- ✅ Rejeição não tratada não derruba as outras renderizações.
- ✅ Handler chamado por referência da função.
- ✅ Testes Rust do runtime (10) e do servidor HTTP (3).
- ✅ Achados de performance: cache de formatadores `Intl` (toLocaleString 30×
  mais rápido) e `TCP_NODELAY` (p99 de 44 ms → 9 ms).

## Fase 3 — Base de aplicação ✅

- ✅ Roteamento por arquivos em `app/`: `page`, `layout` aninhado, `loading`
  (Suspense), `error` (boundary), `not-found`; segmentos `[id]`, `[...slug]`,
  `[[...slug]]`, grupos `(x)` e pastas privadas `_x`. Entries gerados pelo plugin.
- ✅ Navegação no cliente (`Link`, `useRouter`, prefetch, histórico, rolagem),
  `notFound()` e `redirect()` com 404/3xx reais no servidor, inclusive dentro de
  `loading`; 500 sem vazar detalhes; `metadata` (title/description).
- ✅ CSS no SSR: manifest em produção (com preload dos chunks da rota) e grafo do
  Vite em dev. Rota criada/removida em dev aparece sem reiniciar.
- ✅ `fetch` com allowlist (`--allow-net`) e Web Crypto (ADR-0007).
- ✅ Testes de navegação no navegador (`tests/smoke/routes.mjs`) em dev e produção.

## Fase 4 — Server actions e segurança ✅

- ✅ `"use server"` + `action({ input: zod, policy })`; schema e policy
  obrigatórios ([ADR-0003](adr/0003-server-actions-ts-com-seguranca-rust.md)).
  O cliente recebe só stubs; o código da action nunca vai ao navegador.
- ✅ Camada Rust (`crates/security`), nesta ordem, antes de qualquer JS:
  limite de payload (1 MiB), CSRF (header próprio + mesma origem), action
  conhecida, sessão (cookie HMAC, HttpOnly, SameSite=Lax), policy
  (`public`/`authenticated`/`roles`), rate limit por IP e action, JSON Schema.
- ✅ Sessão: `ctx.session.signIn/signOut`, `useSession()` no servidor e no
  cliente (atualiza sem reload); `OXACT_SECRET`.
- ✅ Ops nativas: `hashPassword`/`verifyPassword` (Argon2id em Rust).
- ✅ Testes: 12 de segurança (inclui propriedade: cookie hostil nunca é aceito
  nem causa pânico), 6 HTTP de actions, e2e no navegador em dev e produção.
- Fuzzing com `cargo-fuzz` fica para quando houver CI com nightly; hoje a
  cobertura de entrada hostil é por `proptest`.

## Fase 5 — Dados e cache ✅

- ✅ Loaders em `page.server.ts` (o cliente nunca importa): dados no SSR e na
  hidratação; `GET /_oxact/data` na navegação; `notFound()`/`redirect()` no
  loader; `router.refresh()` automático depois de cada action.
- ✅ `db` (`crates/db`, sqlx) para Postgres, SQLite e MySQL. Postgres prepara a
  query e converte cada parâmetro JSON para o tipo inferido (uuid, timestamptz,
  numeric, jsonb, arrays…); `int8` acima de 2^53 volta como string.
  `` db.sql`...${v}` ``, `db.transaction()` com contexto assíncrono (sem
  misturar requisições concorrentes).
- ✅ Adaptadores: Drizzle (drivers proxy sqlite/pg/mysql) e Kysely (dialeto com
  transações nativas). Validados no exemplo com SQLite; camada Rust validada com
  Postgres real.
- ✅ Cache compartilhado entre isolates (moka): `cache.get/set/wrap`, tags.
- ✅ ISR: `export const cache = { revalidate, tags }` no `page.server.ts`;
  HIT/STALE/MISS, regeneração única em segundo plano, coalescência de misses,
  `revalidateTag()`/`revalidatePath()`. Nunca para quem tem sessão.
  Medido: 227 mil req/s em HIT (p50 0,25 ms).
- Pendente: **Prisma** (exige o query compiler em WASM dentro do bundle; a
  validar) e **Redis** para cache entre réplicas.

## Fase 6 — Bundle e deploy ✅

- ✅ `oxact build`: Vite (cliente + servidor), snapshot do V8 em
  subprocesso, pré-compressão (brotli q11 + gzip) — ~1 s no exemplo.
- ✅ Snapshot do V8 com React e o app avaliados: 4 isolates sobem em 12 ms.
- ✅ `--binary`: **deploy de um arquivo** — o executável é o `oxact` com o
  app anexado (bundle, snapshot, assets e variantes comprimidas). Roda numa
  pasta vazia, sem Node, sem `node_modules`, sem `dist/`.
- ✅ Estáticos em memória com negociação brotli/gzip e `immutable` para
  `/assets`; páginas ISR guardadas já comprimidas.
- ✅ `export const hydrate = false`: página só com HTML e CSS (0 bytes de JS).
- ✅ Bundle de servidor minificado (830 → 540 KB); binário com `strip`
  (105 → 84 MB); orçamento de tamanho no CI (`scripts/budgets.mjs`).
- Próximos passos de tamanho: o V8 domina o executável; detecção automática
  de rotas que dispensam hidratação.

## Fase 7 — Publicação ✅ (pronta para publicar)

- ✅ `npm create oxact` (`packages/create-oxact`): app com rotas, página
  sem JS, loader, action com Zod e cache. Testado do zero até o binário.
- ✅ `@oxact/cli` com binários por plataforma em pacotes opcionais
  (Linux x64/arm64, macOS arm64) — quem usa o framework não instala Rust.
- ✅ Pacotes TS compilados para JS + `.d.ts` (`scripts/build-packages.mjs`,
  tipos estritos) e validados instalando os tarballs como se viessem do npm.
- ✅ Guia (`docs/guia/`), [compatibilidade](COMPATIBILITY.md) e
  [benchmarks](BENCHMARKS.md).
- ✅ Workflow de release (`.github/workflows/release.yml`).
- Licença: MIT. Repositório: github.com/rafagouveia/oxact (privado por enquanto).
- Falta, e depende de você: nome definitivo (Q8), conta/escopo no npm
  (`NPM_TOKEN`) e a primeira tag.

## Fase 8 — Performance e controle ✅

- ✅ Benchmark comparativo: Next em cluster, React Router 8, Node e Bun puros,
  4 cenários, memória e subida, servidor e gerador em núcleos separados.
- ✅ SSR com `renderToPipeableStream` ([ADR-0008](adr/0008-ssr-com-renderizador-de-streams-do-node.md)):
  página pesada 1,9×.
- ✅ Menos custo fixo por requisição (assets por rota, URL sem parse, headers
  planos, threads HTTP dimensionadas).
- ✅ HTTP na thread do isolate com poucas CPUs ([ADR-0009](adr/0009-onde-o-http-roda.md)).
- ✅ Cache de fragmento `<Cached>`, que funciona com sessão.
- ✅ Proteções de compatibilidade com o React (aviso de versão, erro no build).
- 🧪 Build sem Node com Rolldown embutido ([ADR-0010](adr/0010-build-sem-node.md), experimental).
- Descartado com medição: um servidor HTTP por isolate com muitas CPUs; compilar
  um renderizador próprio do React (as proteções resolvem o controle com bem
  menos manutenção; o ganho de escrever texto veio depois com a build oficial
  de strings, na Fase 9).

## Fase 9 — Mais rápido em todos os cenários ✅

- ✅ SSR com a build de strings do React (`react-dom/server.bun`): o HTML vai
  para o Rust como texto, sem `Uint8Array` nem `TextEncoder`
  ([ADR-0011](adr/0011-ssr-com-a-build-de-strings-do-react.md)).
- ✅ `setImmediate` da ponte na fila nativa do event loop (antes, um timer de
  0 ms fazia cada renderização esperar ≥ 1 ms).
- ✅ Sem promise nem `DOMException` por requisição para detectar desconexão.
- ✅ Rotas estáticas num `Map`, metadata e assets calculados uma vez por rota.
- ✅ HTTP servido direto pelo hyper, na thread de cada isolate em qualquer
  número de CPUs ([ADR-0012](adr/0012-http-na-thread-do-isolate-por-padrao.md)).
- ✅ GC sem promoção: microtasks e immediates rodam logo após cada render (antes,
  renders acumulados entre voltas do event loop levavam o GC a promover tudo).
- ✅ Menos trabalho do React por requisição (preloads como elementos fixos,
  script de hidratação só quando preciso, sem error boundaries no servidor).
- ✅ Corrigido: `useId` divergia entre servidor e navegador (teste no CI).
- Resultado: o mais rápido em todos os cenários do benchmark, inclusive contra
  Node e Bun puros; página leve 2× desde a Fase 8 ([BENCHMARKS.md](BENCHMARKS.md)).

## Primeiro projeto real: exemplo de estoque ✅

- ✅ App criado do zero pelo `create-oxact --local` (listas grandes, filtros,
  alterações, histórico, ISR, login de demonstração, teste de ponta a ponta).
- ✅ Corrigido no caminho: `Intl` no nível do módulo quebrava o snapshot; o
  wrapper do CLI acha o binário do clone; o Vite do `dev` usa uma porta livre
  (vários projetos ao mesmo tempo); pacotes ligados a um clone ficam como fonte.

## Fases 10–15 — Paridade com o Next e "só o necessário" ✅

Plano em [PLANO.md](PLANO.md), a partir do [mapa de recursos](MAPA-RECURSOS.md).

- ✅ **Fase 10 — produção:** proxy confiável (`--trusted-proxies`) no rate limit,
  413 em JSON, chave do ISR sem query (allowlist), compressão do HTML em
  streaming (brotli/zstd/gzip), ETag/304, headers de segurança e CSP com nonce,
  rate limit global.
- ✅ **Fase 11 — migração:** `route.ts` (com SSE), `headers()`/`cookies()`,
  `proxy.ts`, `oxact.config.ts` ([ADR-0015](adr/0015-config-em-oxact-config-ts.md)) com
  redirects/rewrites em Rust, metadata completa, sitemap/robots/manifest,
  `error.tsx` no SSR, 401/403 por policy, `public/` no dev.
- ✅ **Fase 12 — só o necessário:** `<Image>` com AVIF/WebP gerados no build e
  otimizador em Rust, fontes self-hosted com subset e fallback ajustado, página
  sem JS detectada sozinha, CSS crítico inline com teto, `<Script>`, Speculation
  Rules, header `Link`, orçamento por rota e `build --analyze`.
- ✅ **Fase 13 — RSC** opcional, só servidor → cliente
  ([ADR-0014](adr/0014-react-server-components.md)).
- ✅ **Fase 14 — produção e DX:** OpenTelemetry no Rust, `after()`, `CacheStore`
  com Redis/disco e invalidação entre réplicas, ISR persistente, SSG e
  `--static`, upload multipart, formulário sem JS, `<Form>`, typed routes, MCP do
  dev, `AGENTS.md`, Web Vitals.
- ✅ **Fase 15 — além do Next:** PPR nativo e `"use cache"`
  ([ADR-0017](adr/0017-ppr-nativo.md)), aquecimento pelo tráfego, rotas paralelas
  e interceptadas, i18n em Rust, draft mode, WebSocket, cron, restart sem
  downtime e sessão com rotação/revogação ([ADR-0016](adr/0016-websocket-cron-restart-e-sessao.md)),
  camada `next/*` e `oxact migrate`.

## Depois da v0

- Build sem Node completo: dev server (HMR) e Tailwind/PostCSS (ADR-0010).

- Prisma (query compiler WASM no bundle).
- Teste com MySQL real; builds e testes em macOS e Windows.
- RSC: misturar rotas RSC e SSR no mesmo app, PPR e interceptação no modo RSC (ADR-0014, 13.7).
- `cargo-fuzz` no CI (nightly) para o decoder de actions e a sessão.
- Observabilidade: `instrumentation.ts`, métricas e logs por OTLP.
