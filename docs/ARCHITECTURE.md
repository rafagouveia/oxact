# Arquitetura

Este documento descreve **apenas o estado atual**. O porquê de cada decisão e as
alternativas descartadas estão nos [ADRs](adr/); o que falta decidir está em
[OPEN-QUESTIONS.md](OPEN-QUESTIONS.md). Itens da stack marcados **P** ainda
aguardam confirmação.

## O produto

Um **framework reutilizável** (como o Next.js), não uma aplicação. Ele impõe o que
afeta performance e segurança e deixa livre o que é gosto pessoal. — [ADR-0006](adr/0006-framework-reutilizavel-opinativo-em-camadas.md)

| Camada | Quem usa | O que escreve | Precisa de Rust? |
|---|---|---|---|
| 1 — padrão | toda aplicação | `app/` em TS/React, `oxact.config.ts` | Não — runtime pré-compilado via npm |
| 2 — opcional | quem precisa de extensão nativa | `native/` (crate Rust: ops, actions, middlewares) | Sim — o CLI compila um binário próprio |

Aplicação típica (camada 1):

```
meu-app/
├── app/
│   ├── layout.tsx            # obrigatório: renderiza <html>
│   ├── page.tsx              # /
│   ├── loading.tsx · error.tsx · not-found.tsx · forbidden.tsx · unauthorized.tsx · global-error.tsx
│   ├── proxy.ts              # opcional: roda antes da rota, só no matcher
│   ├── sitemap.ts · robots.ts · manifest.ts
│   ├── api/eco/route.ts      # route handler: Request → Response
│   ├── api/chat/route.ts     # export const WEBSOCKET: WebSocket (ADR-0016)
│   ├── cron/limpar.ts        # export const schedule: tarefa agendada
│   ├── globals.css
│   ├── tarefas/
│   │   ├── page.tsx          # /tarefas
│   │   └── [id]/page.tsx     # /tarefas/:id
│   ├── (marketing)/precos/page.tsx   # grupo: /precos
│   ├── docs/[...slug]/page.tsx       # catch-all
│   └── _components/          # pasta privada: não vira rota
├── vite.config.ts            # react() + oxact()
├── oxact.config.ts       # redirects, rewrites, headers, trustedProxies, server (ADR-0015)
├── native/                   # só na camada 2
└── package.json
```

As páginas importam tudo de `@oxact/client` (`Link`, `useRouter`,
`useParams`, `notFound`, `redirect`, tipos). O plugin gera os entries; a
aplicação não escreve código de bootstrap.

## Princípios

1. **Um processo só.** Rust é o host; o motor JS vive dentro dele. — [ADR-0001](adr/0001-processo-unico-rust-com-motor-js.md)
2. **Rust é a fronteira de segurança.** O JS só acessa o que o Rust expõe. — [ADR-0003](adr/0003-server-actions-ts-com-seguranca-rust.md)
3. **Refresh instantâneo.** Editar código, cliente ou servidor, não recarrega a página nem recompila Rust. — [ADR-0004](adr/0004-dev-loop-vite-alimentando-v8.md)
4. **Performance medida.** Toda meta é um número verificado no CI. — [ADR-0005](adr/0005-performance-como-requisito-verificavel.md)
5. **Extensão só por API pública.** Nada contorna o núcleo; tudo que a aplicação estende é versionado. — [ADR-0006](adr/0006-framework-reutilizavel-opinativo-em-camadas.md)

## Visão geral

```
┌──────────────────────── 1 processo (binário Rust) ────────────────────────┐
│                                                                           │
│  HTTP (hyper/axum): IP do cliente (proxies confiáveis), rate limit        │
│    │  global opcional, headers de segurança em toda resposta              │
│    │                                                                      │
│    ├─ borda (Rust, sem JS): redirects · rewrites · headers da config ·    │
│    │   estáticos · policy da rota (401/403) · 405 · corpo · rate limit    │
│    │   │                                                                  │
│    │   ├─ app/proxy.ts (só no matcher) ──► isolate                        │
│    │   ├─ route.ts ──► isolate: Request → Response (streaming, SSE)       │
│    │   ├─ upgrade WebSocket ─► hub em Rust (conexões, tópicos, ws.data)   │
│    │   │     └─ só os eventos (open, message, close) ──► isolate          │
│    │   └─ página ───► pool de isolates V8 ──► React SSR (streaming)       │
│    │                    (nonce da CSP) ──► compressão por pedaço ──►      │
│    │                                                                      │
│    ├─ POST /_oxact/action/id ─► camada de segurança (Rust)            │
│                            payload · CSRF · action · sessão e policy ·    │
│                            rate limit · schema                            │
│                              │                                            │
│                              ▼                                            │
│                          action "use server" (TS, no V8)                  │
│                              │ ctx.db · ctx.cache · ctx.fetch             │
│                              ▼                                            │
│                          ops Rust (dados, cache, rede)                    │
│                                                                           │
│  depois do último byte: after() no isolate, com prazo do Rust             │
│  cache: memória (moka) ─► CacheStore opcional: Redis (pub/sub) ou disco   │
│  traces: spans no Rust ─► OTLP/HTTP · log de acesso JSON                  │
│  agendador tokio (app/cron) ──► isolate, com prazo e sem sobreposição     │
│  socket de controle (--handoff) ──► passa os sockets de escuta por fd     │
└───────────────────────────────────────────────────────────────────────────┘
```

## Dev loop

```
oxact dev
 ├─ Vite (processo filho, Node) ── transforma módulos · HMR do navegador · plugin @oxact/vite
 └─ binário Rust ── borda HTTP · SSR no V8
       └─ isolate: ModuleRunner do Vite ──op──► POST /__oxact/invoke (módulos e mudanças)

editar .tsx/.ts ─► Vite ─► WebSocket ─► navegador: Fast Refresh, estado preservado
                       └─► próximo SSR: o isolate pergunta o que mudou, invalida o
                           módulo e quem o importa, e reavalia só isso
editar Rust (framework/ops) ─► recompila ─► reinicia (caso raro)
```

## Build de produção

```
oxact build --app . --binary ./meu-app
 ├─ vite build / vite build --ssr ─► dist/client (manifest) · dist/server/entry.js (minificado)
 ├─ subprocesso `oxact __snapshot` ─► dist/server/snapshot.bin (V8 com React e o app avaliados)
 ├─ pré-compressão ─► .br / .gz ao lado de cada asset
 └─ --binary ─► executável = oxact + [bundle · snapshot · assets · variantes] + trailer

./meu-app            # lê o próprio fim do arquivo, restaura o snapshot e serve
```

## React Server Components (`rsc: true`)

Opcional, por app, só no sentido servidor → cliente ([ADR-0014](adr/0014-react-server-components.md)):

```
um isolate V8 (o mesmo pool, o mesmo snapshot)
 ├─ grafo ssr (React comum) ── createServerApp: loader, metadata, status, ISR,
 │     proxy, route handlers, actions; lê o Flight e escreve o HTML
 └─ grafo rsc (condição react-server) ── layouts e páginas → Flight
navegador: react-dom/client + cliente do Flight + só os "use client"
navegação: GET /_oxact/rsc/<caminho> (redirects, proxy e policies no Rust)
actions: POST JSON validado em Rust (ADR-0003); nenhum decoder de Flight no servidor
```

No build, o plugin-rsc gera os três ambientes e o `@oxact/vite` junta o
grafo ssr (que importa o rsc) em `dist/server/entry.js`. Em dev, o isolate tem
um `ModuleRunner` por grafo.

## Stack

Status: **A** = aceito · **P** = proposto.

### Runtime (Rust)

| Função | Escolha | Status |
|---|---|---|
| Async | `tokio` | A |
| HTTP | `hyper` direto no caminho quente (páginas e arquivos) + `axum` para actions; na thread de cada isolate ([ADR-0012](adr/0012-http-na-thread-do-isolate-por-padrao.md)) | A |
| Borda HTTP | código próprio em `crates/server` (`http.rs`, `options.rs`): IP do cliente via `X-Forwarded-For` de proxies confiáveis, headers de segurança, CSP com nonce, rate limit global. Não há camada de middleware `tower`; o `tower-http` está no `Cargo.toml`, mas não é usado | A |
| WebSocket | upgrade do hyper + `tokio-tungstenite` (só o protocolo); hub próprio de conexões e tópicos em `crates/server/src/ws.rs` ([ADR-0016](adr/0016-websocket-cron-restart-e-sessao.md)) | A |
| Cron | agendador `tokio` e parser de expressões próprios (`crates/server/src/cron`) | A |
| Restart sem downtime | socket de controle Unix e `SCM_RIGHTS` com `rustix` (`crates/server/src/handoff.rs`) | A |
| Compressão do HTML | `brotli` (q4), `zstd` (3) e `flate2` (gzip 1), em streaming com flush por pedaço (`crates/server/src/compress.rs`) | A |
| ETag | SHA-256 truncado do conteúdo, calculado ao carregar os estáticos e ao guardar a página ISR; `304` com `If-None-Match` | A |
| Borda por requisição | código próprio (`crates/server/src/edge.rs`): config, proxy, route handlers e policies; só liga se o app usar algo dele | A |
| Motor JS | `deno_core` 0.413 (V8) + `deno_web` 0.291 (inclui URL e console) + `deno_webidl` 0.260 | A |
| `fetch` no servidor | op própria com `reqwest` + allowlist | A |
| JSON | `serde` + `serde_json` | A |
| Alocador | `mimalloc` | A |
| Assets embutidos | trailer próprio no fim do executável (`crates/bundle`), com as variantes brotli/gzip do build | A |

### Segurança (Rust)

| Função | Escolha | Status |
|---|---|---|
| Validação de payload | `jsonschema` | A |
| Sessão e cookies assinados | implementação própria + `hmac`/`sha2` | A |
| CSRF | header `x-oxact-action` + `Sec-Fetch-Site`/`Origin` (sem token), implementação própria | A |
| Hash de senha | `argon2` | A |
| Rate limit | `governor`, por IP (via proxies confiáveis) e por action; global por IP opcional | A |
| Nonce da CSP | `getrandom` (128 bits por resposta) | A |
| Rotação e revogação de sessão | `kid` no cookie, chaves antigas só verificam; lista de revogação em memória atrás de `RevocationStore` ([ADR-0016](adr/0016-websocket-cron-restart-e-sessao.md)) | A |

### Dados e cache (ops Rust)

| Função | Escolha | Status |
|---|---|---|
| Banco | `sqlx` | A |
| Cache em memória | `moka`: a camada da frente (L1) de todo cache (`crates/runtime/src/cache.rs`) | A |
| Cache distribuído ou persistente | trait `CacheStore` (`crates/runtime/src/store`) atrás da memória: `RedisStore` com `fred` (feature `redis`, ligada no binário; invalidação entre réplicas por pub/sub) e `DiskStore` (arquivo por entrada, escrita atômica, limite de espaço; o ISR volta no boot). Padrão: só memória. [Guia](guia/cache-distribuido.md) | A |

### Observabilidade e erros

| Função | Escolha | Status |
|---|---|---|
| Logs | `tracing` + `tracing-subscriber` (`EnvFilter` global e filtros `Targets` por camada: interesse estático, um `debug!` desligado custa zero) | A |
| Traces | crate `oxact-telemetry`: `tracing-opentelemetry` + `opentelemetry-otlp` por HTTP/protobuf (sem gRPC). Spans criados no Rust, sem `AsyncLocalStorage`; desligado, uma leitura atômica por ponto. [Guia](guia/observabilidade.md) | A |
| Log de acesso | JSON próprio, uma linha por requisição numa thread à parte (`crates/server/src/observe.rs`) | A |
| `instrumentation.ts` | não existe ainda | — |
| Erros | `thiserror` (bibliotecas), `anyhow` (CLI) | A |

### CLI e dev server

| Função | Escolha | Status |
|---|---|---|
| CLI | `clap` | A |
| Watch | `notify` | A |
| Canal com navegador e Vite | WebSocket do `axum` | A |

### JS

| Função | Escolha | Status |
|---|---|---|
| UI | React 19 | A |
| SSR | `renderToPipeableStream` da build de strings (`react-dom/server.bun`), HTML entregue ao Rust como texto ([ADR-0011](adr/0011-ssr-com-a-build-de-strings-do-react.md)) | A |
| Build sem Node | crate `rolldown` + Oxc embutidos ([ADR-0010](adr/0010-build-sem-node.md)) | Proposto |
| Bundler / HMR | Vite com Rolldown + `@vitejs/plugin-react` | A |
| Schemas | Zod 4 | A |
| Linguagem | TypeScript `strict` | A |
| Lint e format | Biome | A |
| Monorepo | pnpm workspaces | A |

### Qualidade

| Função | Escolha | Status |
|---|---|---|
| Testes Rust | `cargo-nextest`, `insta`, `proptest` | A |
| Fuzzing | `cargo-fuzz` (decoder de actions) | A |
| Microbenchmarks | `divan` | A |
| Carga HTTP | gerador próprio (`benchmarks/loadgen`) | A |
| Testes TS | Vitest | A |
| E2E (inclui medir HMR) | Playwright | A |
| CI | GitHub Actions: `clippy -D warnings`, `rustfmt`, `cargo-deny`, `cargo-machete`, benchmarks com limites | A |
| Linker de dev | `mold` | A |
| Release | `cargo-dist` + imagem distroless | A |

## Estrutura do repositório do framework

```
oxact/
├── crates/                 # publicadas como biblioteca (camada 2) e usadas no binário
│   ├── runtime/      # isolates V8, ops (rede, banco, cache, senha), cache compartilhado e CacheStore
│   ├── server/       # axum: SSR streaming, actions, dados, ISR, config, proxy, route handlers
│   ├── security/     # sessão, CSRF, policies, rate limit, JSON Schema, Argon2
│   ├── db/           # Postgres/SQLite/MySQL (sqlx) com tipos inferidos
│   ├── bundle/       # payload do executável, pré-compressão, estáticos
│   ├── telemetry/    # logs, OpenTelemetry (OTLP) e propagação de traceparent
│   └── cli/          # binário: dev / build / start / app embutido
├── packages/
│   ├── router/       # match de rotas, árvore de layouts, Link, hooks, sinais
│   ├── client/       # API das páginas + hidratação e navegação (/start)
│   ├── server/       # createServerApp: SSR, erros, route handlers, proxy, headers()/cookies()
│   ├── vite/         # rotas de app/, entries, manifest, ModuleRunner → V8
│   ├── cli/          # @oxact/cli: shim que chama o binário da plataforma
│   └── create-oxact/ # `npm create oxact` (template)
├── npm/cli-<os>-<arch>/  # binário pré-compilado por plataforma (camada 1)
├── examples/
├── benchmarks/
└── docs/
```

## Riscos conhecidos

| Risco | Mitigação |
|---|---|
| API do `deno_core` instável e acoplada às extensões `deno_*` | versões fixadas juntas; uso isolado na crate `runtime` |
| Environment API do Vite com runtime customizado ainda pouco explorada | validar primeiro na prova de conceito |
| Bibliotecas npm que dependem de Node | acesso a dados via `ctx`; política de compatibilidade em Q6 |
| Publicar e testar binários para várias plataformas | matriz de CI por plataforma; `cargo-dist` |
