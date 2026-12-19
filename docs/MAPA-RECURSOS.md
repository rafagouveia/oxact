# Mapa de recursos: o que falta para ser o melhor framework

Levantamento de 21/11/2026, sobre o commit `b3d10de`. Compara o oxact com o
**Next.js 16.4** e o **Vinext 1.x**, e olha o que outros frameworks fazem bem.

Os relatórios completos, com fontes e referências `arquivo:linha`, estão em:

- [`pesquisa/2026-11-catalogo-externo.md`](pesquisa/2026-11-catalogo-externo.md):
  Next.js 16, Vinext, outros frameworks, dores da comunidade e técnicas de SSR.
  Pesquisa feita pelo Grok 4.7.
- [`pesquisa/2026-11-inventario-e-lacunas.md`](pesquisa/2026-11-inventario-e-lacunas.md):
  o que o oxact tem de fato, os bugs confirmados e a matriz de lacunas.
  Feito pelo Claude Opus 5.5.

Este documento é a síntese. Ele **propõe**; o [ROADMAP](ROADMAP.md) só muda
quando decidirmos.

---

## 1. Em uma página

**Onde já estamos à frente.** Desempenho não é o problema:

- SSR em streaming no V8 com snapshot: o primeiro 200 sai em 95 ms; no Next, em 381 ms.
- ISR em Rust: 130 a 227 mil req/s em HIT.
- `<Cached>`, um cache de fragmento que funciona com sessão; o Next não tem equivalente direto.
- Segurança antes do JS: tamanho, CSRF, policy, rate limit e schema.
- Binário único sem `node_modules`.
- Isolates com teto de CPU e de heap.
- Memória: 0,45 GB contra 3,2 GB do Next.
- Build, HMR e deploy de 2 a 4 vezes mais rápidos que o Next.

**O que nos falta é ter de onde partir.** Hoje um app Next real não consegue ser
portado. Faltam `route.ts`, `headers()`/`cookies()`, middleware (`proxy.ts`),
metadata completa, imagem, fontes, SSG e RSC. Também há **cinco bugs
confirmados**, e um deles é grave em produção: o rate limit atrás de proxy.

**Onde o mercado está:**

- O Next 16.4 empurra o modelo **Cache Components**: `"use cache"`, `cacheLife`,
  `cacheTag` e PPR. Ele vira o padrão no Next 17.
- O cache do Next mudou três vezes em três versões e vazou dados entre usuários
  no patch de novembro de 2026.
- O RSC (protocolo Flight) teve dois RCE críticos: o React2Shell, em dez/2025, e
  outro em out/2026.
- O self-host continua difícil: `sharp`, file tracing, ISR gravado em disco que
  na verdade é RAM, OG via WASM com vazamento de memória.
- O Vinext (Cloudflare) reimplementou a API do Next sobre o Vite. Ganha no build
  (até 4,4×) e no tamanho do bundle (−57%). Em runtime fica só **empatado** com o
  Next, e não persegue Cache Components.

**A tese que sai disso:** ser o framework React **mais rápido, mais simples de
operar e mais seguro**, com cache explícito e visível, segurança em Rust e um
binário só. Não perseguir paridade total de API com o Next: o Vinext gastou o ano
nisso e ainda não fechou. O que vale é uma **camada de compatibilidade com o que
mais aparece em código Next** e um caminho de migração.

---

## 2. Corrigir primeiro: bugs confirmados

Todos são de esforço **P** (dias). Os detalhes e a reprodução estão no
inventário, seção A.2 e A.4.

| # | Problema | Efeito | Onde | Correção |
|---|---|---|---|---|
| 1 | **O rate limit usa o IP do socket e ignora `X-Forwarded-For`** | Atrás do proxy que o guia recomenda, **todos os usuários dividem uma cota só**: 60 por minuto por action. Um cliente abusivo derruba as actions do site inteiro | `crates/server/src/actions.rs:174` | `--trusted-proxies <CIDR>`: ler o XFF da direita para a esquerda; opcionalmente aceitar o PROXY protocol v2 |
| 2 | `payload_too_large` nunca chega ao cliente | O axum responde 413 em texto puro, e o cliente mostra "resposta inválida (413)" | `crates/server/src/lib.rs:120`, `actions.rs:112` | Tratar o `BytesRejection` e devolver o JSON de erro |
| 3 | `docs/page.tsx` fica sombreado por `docs/[[...slug]]` | A página do pai fica inalcançável, sem erro nem aviso. O Next falha o build nesse caso | `packages/vite/src/routes.ts:67-76,108-113` (e `crates/native-build/src/routes.rs:45`) | Erro de build e regex corrigido |
| 4 | `public/` não é servido no `oxact dev` | `/robots.txt` responde 404 no dev | `crates/server/src/dev.rs:410` | Servir `public/` no dev |
| 5 | O CSS do Tailwind chega duplicado no dev | Um `<link>` a mais com o mesmo conteúdo. O Tailwind **funciona**; a suspeita de que não funcionava foi descartada | `packages/vite/src/index.ts:276` | Não descer para os imports de um módulo CSS. Adicionar um teste com Tailwind no CI |
| 6 | A chave do ISR inclui a query string | Uma enxurrada de `?x=1`, `?x=2`… expulsa as páginas legítimas do cache (50 mil URLs, 256 MiB) | `crates/runtime/src/cache.rs:83` | Allowlist de parâmetros de query por rota |
| 7 | `stale-while-revalidate` vai sem valor | A RFC exige `=segundos`; as CDNs ignoram a diretiva | `packages/server/src/index.tsx:616` | Emitir o valor |
| 8 | O `ARCHITECTURE.md` promete o que não existe | Redis, OpenTelemetry, `rust-embed`, `notify`, Playwright, `ctx.db`/`ctx.cache`, `oxact.config.ts` | `docs/ARCHITECTURE.md` | Revisar o documento |

Também fica para depois, no mesmo pacote:

- textos do 404 e do 500 fixos em pt-BR (`packages/router/src/tree.tsx:6`);
- sessão sem revogação: um cookie roubado vale 7 dias;
- sem ETag nem 304.

---

## 3. Lacunas, por área

Legenda:

- **Status:** ✅ tem, ◐ parcial, ❌ não tem, ⊘ não faz sentido para nós.
- **Peso:** D = desempenho, A = adoção (o peso para trocar o Next), X = DX.
- **Esforço:** P = dias, M = 1 a 3 semanas, G = mais de um mês.

### 3.1 O que trava a migração (adoção)

| Recurso do Next | Nós | Peso | Esforço | Como faríamos |
|---|---|---|---|---|
| Route handlers (`route.ts`) | ❌ | **A muito alto**: webhooks, OAuth, APIs, SSE | M | O Rust repassa um `Request` ao isolate e devolve a `Response` em stream (o `deno_fetch` já tem as duas). O limite de corpo, o rate limit e o CSRF opcional ficam no Rust |
| `headers()`, `cookies()`, `connection()` | ❌ (só `session`) | **A alto**: i18n, testes A/B, auth de terceiros | P | Passar os headers filtrados no `RenderInput`. A página que os lê fica fora do ISR |
| `proxy.ts` (antigo middleware) | ❌ | **A alto**: auth, i18n, rewrites | M | Dois níveis. Declarativo em Rust (`redirects`, `rewrites`, `headers`), com custo zero; e `app/proxy.ts` no isolate, antes do SSR |
| Metadata completa (`generateMetadata`, OG, canonical, icons, template) | ◐ só `title`/`description` estáticos | A, SEO | P/M | Estender `MetadataTags` e fazer merge por nível de layout |
| `sitemap.ts`, `robots.ts`, `manifest.ts` | ❌ | A, SEO | P | Rotas especiais geradas pelo plugin e guardadas no cache do Rust |
| SSG, `generateStaticParams`, `output: 'export'` | ❌ | A, D | M | `oxact build --static`. Opção extra: embutir o HTML pré-renderizado no binário, para o ISR já subir quente |
| Upload em actions (FormData com File) | ❌ (o `File` é descartado) | A | M | Multipart em Rust com limite por action |
| Formulário sem JS (progressive enhancement) e `<Form>` | ❌ | A, X | M | POST de formulário na própria URL; o Rust valida e responde 303 |
| Parallel e intercepting routes (`@slot`, `(.)`) | ✅ (Fase 15D; interceptação só no SSR) | A médio (modais) | G | Slots no plugin e no router |
| `error.tsx` no servidor, `global-error` | ◐ só no navegador | X | P/M | Renderizar o 500 com o `error.tsx` mais próximo |
| i18n (o App Router não tem; usa `[lang]` + proxy) | ✅ (Fase 15D) | A | P/M | Negociação de `Accept-Language` em Rust e um parâmetro de raiz `[lang]` |
| `forbidden()`/`unauthorized()`, policy por rota | ◐ policy só nas actions | A, X | P | Policy por layout checada no Rust: 401/403 sem rodar JS |
| Draft mode / preview | ✅ (Fase 15D) | A (quem usa CMS) | P | Cookie assinado pelo Rust que desliga o ISR |
| Camada `next/*` + codemod | ❌ | **A muito alto** | G | Aliases para `next/link`, `next/navigation`, `next/headers`, `next/image` e `next/font`. Não buscar os 99% do Vinext |

### 3.2 Desempenho percebido (Core Web Vitals)

| Recurso | Nós | Peso | Esforço | Como faríamos |
|---|---|---|---|---|
| **Compressão do HTML dinâmico** | ❌ (só estáticos e ISR) | **D alto em rede real** | P/M | brotli ou zstd em nível baixo no `stream_body`, com flush a cada pedaço |
| `next/image` (`srcset`, AVIF/WebP, `priority`) | ❌ | **D (LCP)**, A | M | `/_oxact/image` em Rust (`image`, `fast_image_resize`), com cache. **Sem sharp. Sem SVG no processo**: o otimizador de SVG do Next teve uma falha crítica |
| `next/font` (self-host, `size-adjust`, preload) | ❌ | D (CLS), A | M | Plugin Vite que baixa as fontes no build e gera `@font-face` com fallback ajustado |
| `next/script` (`strategy`) | ❌ (o React 19 cobre parte) | A | P | Componente `<Script>` simples |
| Prefetch que deduplica o layout | ◐ prefetch da rota inteira | D | M | O prefetch pede só o que a rota ainda não tem no cliente |
| Speculation Rules API | ❌ | D (navegação instantânea no Chromium) | P | `<script type="speculationrules">` gerado a partir dos `Link`. O Next não tem |
| 103 Early Hints / `Link: preload` | ◐ preload no HTML | D | P/M | O Rust conhece o CSS e os chunks da rota antes de chamar o V8. Um header `Link` vira 103 na Cloudflare; o 103 nativo exige mudança no hyper |
| View Transitions (`<ViewTransition>`, `transitionTypes`) | ◐ a navegação já usa `startTransition` | X | P | Testar e expor `transitionTypes` no `Link` |
| React Compiler | ◐ deve funcionar, sem teste | D (cliente) | P | Documentar e testar |
| Detecção automática de rota sem JS | ◐ `hydrate = false` manual | D | M | Já está no roadmap. Astro e Fresh mostram que isso é recurso de produto |

### 3.3 Cache e renderização

| Recurso | Nós | Peso | Esforço | Como faríamos |
|---|---|---|---|---|
| **PPR / Cache Components** | ◐ `<Cached>` + ISR | **D alto** | G | **PPR nativo**: o shell (até o primeiro Suspense) fica no cache do Rust e sai no primeiro byte, sem rodar JS; o isolate retoma só os buracos com `prerender` + `resume` |
| `"use cache"`, `cacheLife`, `cacheTag` | ◐ `cache.wrap` + tags | X, A | M | Transform no plugin que envolve a função em `cache.wrap`; perfis de `cacheLife` como presets |
| `revalidateTag(tag, perfil)`, `updateTag` | ◐ | X | P | Aceitar um perfil de SWR. O refresh depois da action já dá o read-your-writes |
| Cache entre réplicas (Redis) e invalidação propagada | ✅ Fase 14 ([guia](guia/cache-distribuido.md)) | D, A (produção) | M | Trait `CacheStore` em Rust com moka, Redis e disco |
| ISR persistente entre restarts | ✅ Fase 14 (disco) | D | P/M | Gravar o cache comprimido em disco ou no próprio binário |
| **Pré-renderização guiada por tráfego** (o TPR do Vinext) | ❌ | D (cache frio) | P/M | **Sem CDN**: o binário conta os hits por rota, grava os top N e aquece o ISR no boot. O Vinext precisa do analytics da Cloudflare |
| **RSC** | ❌ (Q2 aberta) | **A muito alto**, D | **G** | Ver seção 5: é a principal decisão |

### 3.4 Produção e observabilidade

| Recurso | Nós | Peso | Esforço | Como faríamos |
|---|---|---|---|---|
| OpenTelemetry e `instrumentation.ts` | ◐ Fase 14: OTel ✅ ([guia](guia/observabilidade.md)); `instrumentation.ts` ❌ | A (produção) | M | Spans em Rust (`tracing` + OTLP) para requisição, render, action, banco e cache, **sem `AsyncLocalStorage`** |
| `after()` | ✅ Fase 14 ([guia](guia/after.md)) | X | P | Tarefa viva depois do fim da resposta, com orçamento de CPU do Rust |
| Web Vitals (`useReportWebVitals`) | ❌ | X | P | Hook no cliente mais um endpoint opcional |
| Headers de segurança: CSP com nonce, HSTS, nosniff | ❌ (a allowlist nem deixa o app defini-los) | A (checklist) | P | Nonce por requisição gerado no Rust e passado ao React |
| Rate limit em **todas** as rotas e bloqueio de bots | ◐ só nas actions | D, A | P | Camada no `serve_page` |
| Sessão com revogação e rotação de chave | ❌ | A (segurança) | M | Lista de revogação em cache e `kid` no cookie |
| Restart sem downtime | ◐ `SO_REUSEPORT` já existe | A | P | Sinal de handoff; a instância nova sobe do snapshot em cerca de 100 ms |

### 3.5 DX

| Recurso | Nós | Peso | Esforço | Como faríamos |
|---|---|---|---|---|
| **MCP do dev** para agentes (o Next tem desde a 16.0) e `AGENTS.md` | ❌ | X, A (pesa muito em 2026) | P/M | Endpoint MCP no `oxact dev`: rotas, erros de SSR com stack, logs, cache e ISR, tempo por rota. O Rust já tem todos esses dados |
| Typed routes (`href` e parâmetros tipados) | ❌ | X | P | O plugin gera um `.d.ts` com a união das rotas |
| Bundle analyzer por rota | ❌ | X, D | P/M | Relatório do Rolldown por rota no `oxact build --analyze` |
| Diff de hidratação no overlay de erro | ? | X | P | Conferir o que o overlay do Vite já mostra |
| `oxact.config.ts` (Q11) | ❌ | X | P | Necessário para redirects, rewrites, imagens e headers |
| Cache persistente de build | ❌ | X | M | Só vale depois de medir um app com 500 rotas: hoje o build leva cerca de 1 s |

---

## 4. Vantagens que só Rust com V8 embutido dá

Já exploradas:

- snapshot do V8;
- HTTP na thread do isolate;
- ISR e `<Cached>` em Rust;
- segurança antes do JS;
- binário único;
- teto de CPU e heap por isolate;
- drivers de banco e Argon2 nativos;
- `fetch` com allowlist.

**Ainda na mesa**, em ordem de retorno:

1. **Compressão em streaming no Rust.** É o maior ganho em rede real com o menor custo.
2. **PPR nativo.** O shell sai do cache do Rust antes de qualquer JS. O Next precisa de CDN para isso; nós fazemos no processo.
3. **Pré-aquecimento pelo tráfego do próprio binário.** É o TPR do Vinext sem depender de fornecedor.
4. **Imagem e OG nativos** (`image`, `resvg`), sem sharp e sem WASM vazando memória, que são as duas dores do self-host do Next.
5. **OpenTelemetry barato, gerado no Rust.**
6. **CSP com nonce e um WAF leve** antes do JS.
7. **App e banco num arquivo:** SQLite embutido, migrations no binário, replicação no estilo Litestream.
8. **WebSocket, SSE e cron nativos.** Os route handlers do Next não fazem WebSocket, e o Next não tem cron.
9. **Multi-tenant**, com um isolate e um orçamento por tenant.

---

## 5. A decisão grande: RSC

Os dois relatórios concordam que RSC é o **maior bloqueio de compatibilidade**:

- bibliotecas com `"use client"`;
- a expectativa criada pelo Next, pelo Vinext, pelo React Router 8 e pelo Waku.

E concordam que é a **maior superfície de ataque** do Next, por dois RCE críticos
no Flight:

- CVE-2025-55182, o React2Shell;
- GHSA-xqc2-xf4c-x3h3, em out/2026.

Uma observação resolve boa parte do conflito. Os dois RCE estão na
**desserialização do que o cliente manda ao servidor**, ou seja, nos argumentos
das Server Functions em Flight. As nossas actions já não usam Flight: são JSON
validado por schema **em Rust, antes do JS**. Dá para ter RSC só no sentido
**servidor → cliente** (render de Server Components) e manter as actions como
são hoje. Nesse modelo, o servidor nunca desserializa Flight vindo do navegador.

Proposta:

1. Abrir o ADR da Q2 com essa separação.
2. Fazer um spike com `@vitejs/plugin-rsc`, a base do Vinext, do React Router e
   do Waku, para medir no V8 o custo de gerar Flight e mais o HTML.
3. Manter o SSR atual como **caminho rápido** para quem não usa RSC: as páginas
   sem Server Components não pagam nada.
4. Seguir o Waku, não o Next: **RSC sem a matriz de cache**. O cache continua
   explícito: ISR, `<Cached>`, `cache.wrap` e, depois, PPR.

---

## 6. O que não copiar

- **A matriz de cache do Next** (`cacheLife` + `updateTag` + `refresh` +
  `revalidateTag(tag, perfil)` + `unstable_cache`). Mudou três vezes e vazou
  dados. A nossa regra é melhor de explicar: HIT/STALE/MISS visíveis, tags, e
  nunca cachear a página de quem tem sessão.
- **O Edge runtime emulado.** Nossa compatibilidade com as APIs Web (ADR-0007)
  já cobre as bibliotecas feitas para Workers.
- **`inlineCss` global sem teto.** No Next, ele multiplicou o output por página
  (69 MB a partir de 155 KB de CSS). Se fizermos CSS crítico inline, tem que
  haver um limite.
- **Paridade de 99% da API.** Uma camada de compatibilidade com o mais usado e um
  codemod rendem mais.
- **Otimizador de SVG dentro do processo**, com `sharp` ou `librsvg`.
- **Deploy em Workers.** Vai contra a tese do binário único.

---

## 7. Roadmap proposto em três ondas

### Onda 1: agora (2 a 4 semanas). Corrigir e destravar a migração

1. Os 8 itens da seção 2. O rate limit atrás de proxy vem primeiro.
2. Compressão dinâmica em streaming.
3. `headers()`/`cookies()` no loader e na página.
4. `route.ts` com `Request`/`Response`.
5. `proxy.ts` mínimo, mais redirects, rewrites e headers declarativos
   (`oxact.config.ts`, fechando a Q11).
6. Metadata completa, `sitemap.ts`/`robots.ts` e CSP com nonce.
7. ADR da Q2 (RSC) e o spike de medição.

### Onda 2: próximo (1 a 3 meses). Paridade no que todo app Next usa

1. RSC no sentido servidor → cliente, com as actions mantidas em JSON e Rust.
2. `<Image>` nativo e fontes self-hosted.
3. SSG, `generateStaticParams` e HTML pré-renderizado embutido no binário.
4. OpenTelemetry nativo, `after()`, `CacheStore` com Redis e invalidação entre réplicas.
5. Upload multipart, formulário sem JS e `<Form>`.
6. Typed routes, o **MCP do dev** e speculation rules.

### Onda 3: depois. Ir além do Next

1. **PPR nativo** e `"use cache"` como açúcar sobre `cache.wrap`.
2. **Pré-aquecimento guiado pelo tráfego.**
3. Parallel e intercepting routes, i18n com parâmetro de raiz e draft mode.
4. Camada `next/*` e codemod de migração.
5. 103 Early Hints, ETag/304, WebSocket/SSE e cron nativos.
6. Build 100% sem Node (Q12), Windows e macOS x64.

**Por que nessa ordem:**

- A Onda 1 é barata e tira os bloqueios que impedem portar **qualquer** app real.
- A Onda 2 é cara, por causa do RSC, mas sem ela migrar vira reescrever.
- A Onda 3 transforma a arquitetura em vantagem que o Node não alcança com facilidade, e não apenas em paridade.

---

## 8. O que significa "o melhor framework possível"

Critérios para medir cada decisão. Todos verificáveis, como pede o
[ADR-0005](adr/0005-performance-como-requisito-verificavel.md):

1. **Rápido de verdade, com prova pública.** Benchmarks reproduzíveis contra
   Next, React Router, Vinext, Node e Bun, rodados no CI e publicados no site.
   Falta incluir o **Vinext** no benchmark.
2. **Cache que dá para explicar numa frase,** e visível: header `x-cache`, o MCP e
   o OpenTelemetry mostram HIT, STALE e MISS.
3. **Seguro por construção.** Nenhum byte do cliente chega ao JS sem passar pelo
   Rust. Fuzzing do decoder e da sessão no CI.
4. **Operar é `./app`.** Um arquivo, sem `node_modules`, sem sharp, sem file
   tracing, com restart sem downtime e OpenTelemetry pronto.
5. **Migrar do Next em uma tarde** para os casos comuns: camada `next/*`,
   codemod, guia e uma tabela de compatibilidade honesta.
6. **DX de 2026.** HMR abaixo de 100 ms (já temos 75 ms), MCP para agentes,
   `AGENTS.md`, rotas tipadas e erros que apontam a linha.
7. **Pouca API, bem escolhida.** Cada recurso novo passa por ADR. Menos
   superfície é menos bug e menos CVE.

Metas novas sugeridas para o ADR-0005, que passam a ser medidas:

- LCP de uma página com imagem;
- bytes de HTML comprimido por página;
- tempo de uma migração-teste de um app Next pequeno;
- TTFB do shell com PPR.
