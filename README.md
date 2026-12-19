# Oxact

Framework full-stack para criar aplicações React. O runtime é **um único binário Rust** que embute o motor JavaScript,
renderiza React no servidor e atua como camada de segurança e de dados para as
server actions — com refresh instantâneo no desenvolvimento.

Quem cria uma aplicação escreve só TypeScript/React; Rust é opcional, para
extensões nativas.

O projeto nasceu como RustReact. Para o lançamento público escolhemos **Oxact**. O nome combina *ox*, de *oxide*, em referência ao Rust, e *act*, de React.

O código está em fase pré-beta. Para [começar um app](#começar-um-app), gere e instale os pacotes locais deste repositório. A distribuição no npm ainda está pendente.

No Windows x64, use o servidor HTTP padrão ou `--http shared`. O modo `--http isolates` fica indisponível. O empacotamento local foi exercitado no Windows, e a distribuição de binários ainda depende da validação do runtime MSVC. Os testes de compatibilidade em Linux x64, Linux ARM64 e macOS Apple Silicon foram feitos em revisões de desenvolvimento. Consulte o [guia de configuração](docs/guia/configuracao.md) e o [roteiro](docs/ROADMAP.md).

O que já funciona:

- React 19 com SSR em streaming (Suspense) dentro do V8 embutido, servido pelo
  hyper, com hidratação no navegador;
- React Server Components opcionais (`rsc: true`,
  [ADR-0014](docs/adr/0014-react-server-components.md)), PPR e `"use cache"`
  ([ADR-0017](docs/adr/0017-ppr-nativo.md));
- `oxact dev`: HMR com Fast Refresh (estado preservado) e SSR em dev no
  mesmo V8, reavaliando só o módulo alterado;
- rotas por arquivos em `app/` (layouts, loading, error, not-found, `[id]`,
  `[...slug]`, grupos), navegação no cliente, 404/3xx/500 reais, CSS no SSR;
- server actions `"use server"` com Zod, policy obrigatória e a camada de
  segurança em Rust (CSRF, sessão assinada, rate limit, JSON Schema) antes do JS;
  login/logout com Argon2id nativo e `useSession()`;
- dados: loaders em `page.server.ts`, `db` para Postgres/SQLite/MySQL com
  Drizzle e Kysely, cache compartilhado e ISR com `revalidateTag()`;
- **cache de fragmento** `<Cached>`: o HTML de um trecho fica no cache do Rust,
  inclusive em páginas de quem está logado;
- `fetch` com allowlist e Web Crypto no servidor;
- isolates com limite de CPU, memória e tempo, recriados quando falham;
- **deploy de um arquivo**: `oxact build --binary` gera um executável com o
  app, o snapshot do V8 e os assets pré-comprimidos embutidos.
- experimental: `oxact build --native` empacota sem Node, com o Rolldown
  embutido no binário ([ADR-0010](docs/adr/0010-build-sem-node.md)).

## Migração e entrega no navegador

O [guia de migração](docs/guia/migrar-do-next.md) inclui um piloto SQLite com
prévia e saída em cópia nova. O [guia de agentes](docs/guia/agentes-e-mcp.md)
explica como verificar bloqueios no JSON. O adaptador de autenticação requer
revisão. O comando não transfere o banco nem converte sessões existentes.

Em produção, [SSR](docs/guia/so-o-necessario.md) pode dispensar hidratação pelo
grafo da rota. Em [RSC](docs/guia/rsc.md) o Flight pode decidir por resposta.
Confira a [página sem interação](examples/rsc/app/estatica/page.tsx) e o
[filtro com teclado](examples/rsc/app/filtro/filtro.tsx). Na tabela interativa
de 300 linhas, o JS externo SSR caiu de 77.791 para 76.104 bytes gzip em duas
etapas. A leitura manteve zero JS executável. O [ensaio interativo](docs/BENCHMARKS.md)
explica por que isso não demonstra redução de RAM ou aumento da vazão.
Para medir latência com a mesma taxa por alvo e conferir recuperação após
saturação, use a [rampa local](benchmarks/capacity/README.md).

## Série histórica de leitura e contador

Medido em 2026-11-22 (build release, Ryzen 7 5700X3D, mediana de 3 rodadas, com
a máquina ociosa no início; com 1 núcleo, o servidor fica numa CPU e o gerador de
carga nas outras; detalhes em
[benchmarks/results/latest.md](benchmarks/results/latest.md)). Next.js 16.4.6 e
Vinext 1.4.6 (a versão da API do Next sobre o Vite, da Cloudflare) com o App Router:

| Métrica | Oxact | Next.js 16 | Vinext 1.4 |
|---|---:|---:|---:|
| Página pesada, SSR a cada requisição, 1 núcleo | **731 req/s** | 67 | 68 |
| … no modo Server Components (`rsc: true`) | **109 req/s** (1,6×) | 67 | 68 |
| Página pesada em cache (ISR), 1 núcleo | **32,9 mil req/s** | 755 | 1.173 |
| Página leve, 1 núcleo | **26,1 mil req/s** (Bun puro: 28,5 mil) | 704 | 645 |
| Memória após carga, 16 threads | **0,92 GB** | 6,0 GB | 5,6 GB |
| JS numa página estática / com um contador (brotli) | **0 / 65 KB** | 112 / 113 KB | 117 / 117 KB |
| Capa de 2400×1600 em tela de 1280 px | **11,9 KB** AVIF | 42,9 KB WebP | 7,1 MB (PNG original) |
| PPR: 1º byte / CPU por requisição | **0,58 ms / 0,70 ms** | 1,59 ms / 14,9 ms | sem PPR |
| Build de produção limpo | 1,33 s | 3,28 s | 2,26 s |
| HMR: gravação → tela atualizada | **72 ms** | 296 ms | 391 ms |
| Artefato de deploy | 115 MB, 1 arquivo, sobe em 87 ms | 46 MB + Node | 72 MB + Node |

Também medidos: React Router 8 (pesada 354 req/s, build 0,59 s, HMR 68 ms) e
Node e Bun puros. Onde o Oxact perde (página leve contra o Bun puro, Server
Components sem cache, build, tamanho do artefato, SSE com mais de 64 streams por
isolate) e o método completo: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

## Começar um app

Use o gerenciador de pacotes que preferir: npm, pnpm, yarn ou bun. O Vite roda
com o Node 24+ ou com o Bun.

Enquanto os pacotes não estão no npm, o clone gera os mesmos pacotes (`.tgz`)
que seriam publicados, e o app os instala com qualquer gerenciador. O clone em
si usa pnpm (workspace) e precisa de Rust 1.98+:

```
git clone https://github.com/rafagouveia/oxact.git
cd oxact
cargo build --release -p oxact-cli
corepack pnpm install
node scripts/pack-local.mjs                     # gera target/pacotes/*.tgz

node packages/create-oxact/bin/create.js ../meu-app --local . --pm npm   # npm, pnpm, yarn ou bun
cd ../meu-app
npm install && npm run dev                      # http://127.0.0.1:3000
```

Com yarn 1, instale com `yarn install --ignore-platform` (só no modo local).
Para desenvolver o próprio framework com edições valendo na hora, troque
`--local` por `--link` (pnpm).

Abra http://127.0.0.1:3000 e edite `app/page.tsx`. O guia completo está em
[docs/guia/](docs/guia/README.md).

## Desenvolvendo o framework

### Rodando o exemplo

Requisitos: Rust 1.98+, Node 24+ (pnpm via corepack).

```
cargo build
cd examples/hello && corepack pnpm install
```

Desenvolvimento (HMR):

```
DATABASE_URL=sqlite:dev.db ../../target/debug/oxact dev --app . --port 3000
```

Produção:

```
../../target/release/oxact build --app . --binary ./hello-app
DATABASE_URL=sqlite:app.db OXACT_SECRET=... PORT=3000 ./hello-app --insecure-cookies
```

O `hello-app` é autossuficiente: copie só ele para o servidor (sem Node e sem
`node_modules`). `oxact start --dist dist` também serve o mesmo build a
partir da pasta.

`--insecure-cookies` só para HTTP local; em produção use HTTPS e omita a flag.

### Testes e benchmark

Da raiz do repositório:

```
cargo test --workspace
node --test tests/unit/*.test.mjs
BENCH_ROUNDS=3 BENCH_EXTRAS=1 benchmarks/run.sh   # SSR, bytes por rota, PPR e WebSocket; em benchmarks/results/
node benchmarks/dev.mjs                            # build, dev, HMR e deploy
```

Testes de fumaça (precisam de um Chromium headless):

```
node tests/smoke/hydration.mjs <chrome-headless> http://127.0.0.1:3000/
node tests/smoke/routes.mjs <chrome-headless> http://127.0.0.1:3000
node tests/smoke/actions.mjs <chrome-headless> http://127.0.0.1:3000
node tests/smoke/hmr.mjs <chrome-headless> http://127.0.0.1:3000/ examples/hello/app/page.tsx
```

## Documentação

| Arquivo | Conteúdo |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | A arquitetura **como está agora** — só o que foi aceito ou está proposto. |
| [docs/adr/](docs/adr/) | Registro de decisões: o porquê de cada escolha e as alternativas descartadas. |
| [docs/OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md) | O que ainda não foi decidido. |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Ordem de execução das próximas fases. |
| [docs/guia/](docs/guia/README.md) | Guia de uso: rotas, dados, actions, cache, deploy, configuração. |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | O que roda no runtime (bancos, ORMs, SDKs, Node). |
| [docs/BENCHMARKS.md](docs/BENCHMARKS.md) | Comparativo com Next.js, React Router, Node e Bun. |
| [site/](site/README.md) | Página de apresentação (estática), com os números do benchmark. |

## Contribuição e segurança

Veja [como contribuir](CONTRIBUTING.md), [como reportar falhas de segurança](SECURITY.md) e o [roteiro](docs/ROADMAP.md).

## Licença

[MIT](LICENSE).
