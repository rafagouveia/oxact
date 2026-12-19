# Plano de execução: paridade com o Next e "só o necessário"

Parte de [MAPA-RECURSOS.md](MAPA-RECURSOS.md) (21/11/2026). Cada fase termina com:

- testes (Rust, unitários de JS e smoke no navegador);
- `cargo clippy -D warnings` limpo;
- documentação atualizada: `docs/guia/` e o site em pt e en;
- números do [ADR-0005](adr/0005-performance-como-requisito-verificavel.md) conferidos.

Quando uma fase fecha, ela entra no [ROADMAP](ROADMAP.md) como concluída.

A regra que atravessa tudo: **o navegador recebe só o que a página usa.** Só o
JS dos componentes que interagem, só o CSS das rotas visitadas, só as fontes e os
tamanhos de imagem que aparecem na tela.

## Fase 10: correções e base de produção (servidor Rust)

1. Rate limit atrás de proxy: `--trusted-proxies <CIDR,...>` e `X-Forwarded-For` lido da direita para a esquerda; o mesmo IP vale nos logs.
2. `payload_too_large` em JSON, com teste do código de erro.
3. Chave do ISR sem query string por padrão (allowlist por rota: `cache.query = ["page"]`).
4. `stale-while-revalidate=<s>` com valor.
5. **Compressão do HTML dinâmico em streaming** (brotli e gzip com nível rápido e flush por pedaço; zstd quando o `Accept-Encoding` pedir).
6. ETag forte e 304 para estáticos e páginas ISR.
7. Headers de segurança por padrão (`nosniff`, `Referrer-Policy`, `frame-ancestors`, HSTS opcional) e **CSP com nonce** por requisição, passado ao React.
8. Rate limit opcional em todas as rotas (não só nas actions).

## Fase 11: o que trava a migração (rotas e APIs)

1. Conflito entre `page` e `[[...slug]]`: erro de build. Servir `public/` no dev. CSS duplicado no dev, com um smoke test com Tailwind.
2. `headers()`, `cookies()` e `connection()` no loader e na página. Quem lê esses valores fica fora do ISR.
3. **Route handlers (`route.ts`)** com `Request`/`Response` em streaming. Limite de corpo e rate limit no Rust.
4. **`oxact.config.ts`** (fecha a Q11): `redirects`, `rewrites`, `headers`, `images`, `trustedProxies`, aplicados em Rust sem rodar JS.
5. **`proxy.ts`** no isolate antes do SSR: `next()`, `redirect`, `rewrite` e headers.
6. Metadata completa (`generateMetadata`, Open Graph, canonical, icons, template, `alternates`). `sitemap.ts`, `robots.ts`, `manifest.ts`.
7. `error.tsx` também no SSR, `global-error.tsx`, e textos do 404 e do 500 neutros e traduzíveis.
8. `forbidden()`/`unauthorized()` e policy por layout checada no Rust.

## Fase 12: assets e só o necessário

### Imagens

1. Componente `<Image>`: `srcset`/`sizes`, `width`/`height` obrigatórios ou inferidos (zero CLS), `loading="lazy"` por padrão, `priority` (que gera `fetchpriority="high"` e o preload) e placeholder blur.
2. Endpoint `/_oxact/image` em Rust: redimensiona e recodifica para AVIF ou WebP conforme o `Accept`, com qualidade e largura numa allowlist e cache em memória e disco.
3. **No build**: as imagens importadas (`import foto from "./foto.jpg"`) e as de `public/` têm as variantes geradas antes. O executável já sai com elas, sem trabalho em runtime.
4. Proteções:
   - limite de pixels decodificados (bomba de descompressão);
   - `remotePatterns` para imagens externas;
   - **SVG nunca decodificado no processo**: o arquivo é servido como está.
5. Aviso no build para imagem pesada sem `<Image>`.

### Fontes

1. `@oxact/font`: fontes do Google ou locais baixadas no build e servidas do próprio domínio.
2. **Subset por `unicode-range`**, `font-display: swap` e fallback com `size-adjust`/`ascent-override` calculados (zero CLS).
3. Preload só das fontes usadas na rota.

### JS e CSS

1. **Página sem interação não leva JS**: detecção automática no build, quando a rota não tem estado, efeitos nem handlers. `hydrate = false` vira o padrão inferido.
2. **Só o JS necessário**:
   - chunks por rota com `modulepreload` só do que a rota usa;
   - `<Script strategy="afterInteractive|lazyOnload">`;
   - orçamento de JS e CSS **por rota** no build (`scripts/budgets.mjs`).
3. **Só o CSS necessário**:
   - CSS por rota, sem folha global gigante;
   - CSS crítico inline com teto (padrão 14 KB) e o resto em `<link>`;
   - nunca duplicar o CSS no HTML e na navegação.
4. Speculation Rules a partir dos `Link` e prefetch que não baixa de novo o que já está no cliente.
5. Header `Link: rel=preload` (vira 103 Early Hints na CDN) com o CSS, as fontes e a imagem `priority` da rota.
6. `oxact build --analyze`: relatório por rota do que pesa (JS, CSS, imagens e fontes).

## Fase 13: React Server Components (sentido servidor → cliente)

1. ADR da Q2 e spike com `@vitejs/plugin-rsc`, medindo o custo do Flight mais o HTML no V8.
   Feito: [ADR-0014](adr/0014-react-server-components.md), aceito.
2. RSC: só os componentes `"use client"` vão ao navegador. É o "só o JS necessário" levado ao limite.
   Feito (13.2–13.6): `rsc: true`, navegação por Flight, ISR de HTML e de
   Flight, dev com HMR, smoke tests e [guia](guia/rsc.md). Fica para depois
   (13.7): rotas RSC e SSR no mesmo app, preload de fontes e CSS inline no modo
   RSC, action como prop de Server Component.
3. **As actions continuam JSON validado em Rust**: o servidor nunca desserializa Flight vindo do cliente, que é a classe do React2Shell.
4. O SSR atual continua como caminho rápido para quem não usa Server Components.

## Fase 14: produção e DX

1. OpenTelemetry nativo (`tracing` + OTLP) e `after()`. **Feito (parte A)**;
   falta o `instrumentation.ts` ([guia](guia/observabilidade.md#o-que-ficou-de-fora)).
2. `CacheStore` com moka, Redis e disco; `revalidateTag` propagado entre réplicas; ISR persistente.
   **Feito (parte A)** ([guia](guia/cache-distribuido.md)).
3. SSG, `generateStaticParams`, `build --static` e HTML embutido no binário.
4. Upload multipart em actions, formulário sem JS e `<Form>`.
5. Typed routes, o **MCP do `oxact dev`**, `AGENTS.md` e `useReportWebVitals`.

## Fase 15: além do Next

1. PPR nativo: o shell sai do cache do Rust, e os buracos são retomados com `resume`. `"use cache"` como açúcar sobre `cache.wrap`. Feito ([ADR-0017](adr/0017-ppr-nativo.md), [guia](guia/ppr.md)); falta o PPR no modo RSC.
2. Pré-aquecimento do cache guiado pelo tráfego do próprio binário. Feito (`server.warm`, `oxact build --warm`).
3. Parallel e intercepting routes, i18n com parâmetro de raiz e draft mode. **Feito (15D)**; no modo RSC, sem interceptação nem memória do slot na navegação.
4. Camada `next/*` e codemod de migração. Parte B feita: `@oxact/next` (com o plugin `nextCompat()`), `oxact migrate` e o guia [Migrar do Next.js](guia/migrar-do-next.md).
5. WebSocket e SSE nativos, cron, restart sem downtime e sessão com revogação.

## Como executar

As fases 10, 11 e 12 andam **em paralelo**, cada uma em sua worktree e com um
agente. O spike de RSC (13.1) roda junto, como pesquisa. Integração na `main`:
uma fase por vez, com toda a suíte rodando depois de cada merge.

Builds Rust usam sempre o `target/` do projeto (`CARGO_TARGET_DIR` apontando
para ele), nunca um diretório novo.
