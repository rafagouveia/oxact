# Catálogo externo — desempenho e otimização

Pesquisa somente leitura, fechada em **21 de novembro de 2026**.
Foco: o que os concorrentes têm, com fonte, para decidir o que o oxact precisa ter.
Nenhum número abaixo foi inventado. Quando o número vem do próprio fornecedor, isso está dito.
Quando a fonte não foi achada, está dito.

Contexto interno usado só para calibrar o catálogo: o oxact (v0) já faz SSR em streaming de React 19 no V8, roteamento por arquivos em `app/`, server actions com política obrigatória e um portão de segurança em Rust antes do JS, HMR via Vite, ISR com tags, cache de fragmento `<Cached>`, snapshot do V8, pré-compressão brotli/gzip e deploy de um binário. Não tem RSC, PPR, `next/image`, React Compiler, i18n nem OpenTelemetry (este último está no “depois da v0”).

Linha do tempo do Next.js usada daqui para baixo:

| Versão | Data | O que mudou para desempenho |
| --- | --- | --- |
| 16.0 | 21 out 2025 | Turbopack estável e padrão. Cache Components (`"use cache"` + PPR). `proxy.ts`. React 19.2. React Compiler opt-in estável. |
| 16.1 | 18 dez 2025 | Cache de filesystem do Turbopack no `dev` estável e ligado. Bundle analyzer experimental. |
| 16.2 | 18 mar 2026 | Startup ~400% mais rápido e render ~50% mais rápido (números da Vercel). `transitionTypes` no `Link`. SRI no Turbopack. |
| 16.3 | 3 ago 2026 | Dev até ~90% menos RAM em apps grandes. Cache de build persistente. React Compiler em Rust, experimental. |
| 16.4 | 6 out 2026 | Cache Components recomendado e padrão no `create-next-app`. Vira padrão no Next 17. Partial Prefetching. React 19.3. |
| 16.4.1 | 14 out 2026 | Patch de segurança (RCE em `use cache` / otimizador de imagem). |
| 16.4.5 | ~7 nov 2026 | Patch de segurança (vazamento entre usuários no cache, entre outros). |
| 16.4.6 | 9 nov 2026 | Último release visto no GitHub: backport de correções, não features. Não reconferi o npm em 21 nov. |

Node mínimo do Next 16: 20.9. TypeScript 5.1+. Navegadores: Chrome/Edge/Firefox 111+, Safari 16.4+.

---

## 1. Next.js 16.x

O modelo mental de 2026 não é mais o de 2023. Até o Next 14 o App Router cacheava `fetch` por padrão. No 15 o padrão virou dinâmico. No 16 o cache é opt-in, escrito no código com `"use cache"`, e o PPR deixa de ser flag. No 16.4 a Vercel recomenda esse modelo para todo app; no 17 ele vira o padrão. Quem só lê tutorial antigo descreve um framework que não existe mais.

### 1.1 Renderização

| Recurso | O que faz | Ganho | Por dentro (1–2 frases) | Maturidade em 21 nov 2026 |
| --- | --- | --- | --- | --- |
| RSC (React Server Components) | Componente que só roda no servidor. O cliente recebe o resultado serializado (Flight), não o código. | Menos JS no navegador. Dados não precisam de um endpoint extra. | O servidor renderiza a árvore, emite o payload Flight e o cliente reidrata só os Client Components (`"use client"`). O HTML inicial pode sair em streaming junto. | Estável. É o modelo do App Router desde o Next 13. |
| SSR em streaming | Manda o HTML conforme os Suspense resolvem, em vez de esperar a página inteira. | TTFB cai; o usuário vê o shell enquanto o dado lento chega. | `renderToReadableStream` / pipeable stream. Cada `<Suspense>` é um buraco que o servidor preenche depois, na mesma resposta. | Estável. |
| SSG | HTML gerado no build para rotas conhecidas (`generateStaticParams`). | Resposta servida de CDN, sem compute por request. | No build o Next renderiza as URLs listadas e grava HTML + payload RSC. Sem a lista, a rota espera o primeiro request ou cai no shell (ver ISR abaixo). | Estável. Com Cache Components, o equivalente é o shell estático + `"use cache"`. |
| ISR | Página estática que revalida em background depois de um prazo ou de um tag. | Quase o custo de um estático, com conteúdo que muda. | A primeira resposta (ou a do build) fica em cache. No prazo, o próximo request recebe o velho e dispara uma regeneração. `revalidateTag` / `revalidatePath` invalidam sob demanda. | Estável. A API antiga `export const revalidate` some quando `cacheComponents` está ligado; o substituto é `cacheLife`. |
| PPR / Cache Components | A mesma URL mistura shell estático e buracos dinâmicos. | Primeira visita rápida mesmo em página personalizada. O shell pode sair da CDN; só o buraco paga compute. | O build (ou o runtime) separa o que está sob `"use cache"` do que lê cookie, header ou dado por request. Os buracos são `<Suspense>`. O cliente recebe o shell já e o restante em stream. | Estável como modelo desde o 16.0 (`cacheComponents: true`). A flag `experimental.ppr` foi removida. Recomendado para todo app no 16.4. Padrão de projetos novos no `create-next-app` do 16.4. Padrão do framework só no Next 17. |
| `"use cache"` | Marca página, componente ou função como cacheável. A chave sai do compilador, não de um array manual. | O pedaço cacheado não rerenderiza enquanto a entrada não muda. Também entra no cache do cliente na navegação. | O compilador observa os argumentos e os fechamentos e gera a chave. `cacheLife('hours')` define o perfil (stale / revalidate / expire). `cacheTag('posts')` dá um nome para invalidar depois. | Estável com a flag. Sem a flag, a diretiva não é o modelo ativo. |
| `cacheLife` / `cacheTag` | Perfis nomeados (`seconds`, `minutes`, `hours`, `days`, `max`, ou objeto) e tags de invalidação. | Dá para ter SWR (serve o velho, revalida atrás) sem TTL mágico espalhado. | `cacheLife` grava o perfil junto da entrada. `revalidateTag('x', 'max')` marca a tag como stale segundo aquele perfil. | Estável no 16. O `revalidateTag` de um argumento só está depreciado. |
| `revalidatePath` / `revalidateTag` | Invalidação sob demanda por URL ou por tag. | Um CMS ou uma action atualiza o cache sem rebuild. | `revalidateTag(tag, profile)` é SWR. `updateTag(tag)` (só em Server Action) expira e relê na mesma request (read-your-writes). `refresh()` só refresca o que não está em cache. | Estável. A assinatura nova do `revalidateTag` é do 16.0. |
| Dynamic IO | Tudo que lê o request (cookies, headers, `searchParams`, `new Date()`, `Math.random()`, `fetch` fora de `"use cache"`) torna aquele trecho dinâmico. | O resto da página continua estático. O erro aparece no dev se a navegação deixar de ser instantânea. | Era a flag `experimental.dynamicIO`. Foi absorvida por `cacheComponents`. O Next valida no dev se a rota ainda navega instantâneo e aponta o código que bloqueia. | Estável como comportamento do Cache Components, não como flag separada. |
| `ensureStatic` | Falha o build se a rota (ou o prefetch, ou o shell) deixar de ser estática. | Trava o custo: um avatar com cookie não pode “vazar” para dentro de um blog que deveria ser CDN. | Export de segmento: `'shell'`, `'prefetch'` ou `'navigation'`. Pode ficar no layout e valer para as páginas filhas. | Estável no 16.4, só com Cache Components. |
| `navigation()` / `prefetch()` | Adia um pedaço cacheado para a navegação de verdade, ou para um prefetch explícito. | Prefetch deixa de baixar a thread inteira de um e-mail que o usuário nunca abre. | `await navigation()` de `next/cache` tira aquele subárvore do prefetch. `await prefetch()` tira do shell e só inclui quando o `Link` pede prefetch. | Estável no 16.4. |
| Partial Prefetching | O prefetch da navegação cliente baixa o shell na hora e o resto só quando o link pede, ou quando entra na viewport. | Menos bytes por link. Navegação ainda parece instantânea no que foi pré-buscado. | Liga com `partialPrefetching: true` ao lado de `cacheComponents`. Sem setar, o 16.4 avisa. Links normais compartilham o App Shell; `prefetch={true}` pede a página completa. | Parte do modelo desde o 16.4. O shell para params fora do `generateStaticParams` existe desde o 16.3. |

Como o PPR funciona, em uma frase a mais: a resposta estática traz o HTML do shell com fallbacks; um “postponed state” descreve os buracos; o runtime retoma a renderização só desses buracos e faz stream. Em CDN, o shell não precisa ir até a origem.

### 1.2 Roteamento

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| Layouts aninhados | `layout.tsx` envolve as páginas filhas e não remonta na navegação entre irmãs. | Menos trabalho no cliente e menos bytes: o layout não volta no prefetch de cada filho. | O App Router trata o layout como segmento persistente. O prefetch do 16 deduplica: 50 links de produto baixam o layout uma vez. | Estável. A deduplicação é do 16.0, sem flag. |
| Rotas paralelas | Slots nomeados (`@modal`, `@feed`) renderizam ao mesmo tempo no mesmo layout. | Dá para manter um feed vivo enquanto um modal troca, sem desmontar o resto. | Cada slot é um segmento. Desde o 16, todo slot precisa de `default.js`, senão o build quebra. | Estável. O `default.js` obrigatório é breaking do 16. |
| Intercepting routes | `(.)foto/[id]` mostra a foto em modal se você veio de dentro do app, e como página cheia se abriu a URL direto. | URL compartilhável sem pagar uma navegação completa quando o contexto já está na tela. | Convenções `(.)`, `(..)`, `(...)` casam um segmento paralelo com a rota “de verdade”. | Estável. |
| Route groups | `(marketing)` organiza pastas sem entrar na URL. | Layouts diferentes (site vs. app logado) sem custo de URL nem de bundle extra por si só. | O parêntese é ignorado no path. Serve para separar layouts e para code splitting por grupo. | Estável. |
| `loading.tsx` / `error.tsx` / `not-found` / `template.tsx` | Boundaries de Suspense, erro e 404 por segmento. `template` remonta, `layout` não. | Streaming instantâneo do fallback. Erro de um segmento não derruba a página. | `loading.tsx` vira o fallback do Suspense daquele segmento. | Estável. |
| `proxy.ts` (ex-middleware) | Função que corre na borda da rede, antes do cache e da renderização: redirect, rewrite, header, geolocalização. | Tira auth e redirect do caminho de render. Um redirect aqui não paga RSC. | Roda no runtime Node. `middleware.ts` ainda existe para Edge, depreciado, some numa major futura. | Estável como `proxy`. Edge middleware depreciado. |
| Route Handlers | `route.ts` com `GET`/`POST`/… no App Router. Substitui grande parte das API Routes. | Endpoint no mesmo deploy, com o mesmo cache e o mesmo tracing. | Web `Request`/`Response`. Pode ser estático ou dinâmico pelas mesmas regras de cache. No 16.4.6 o servidor passa a comprimir a resposta se ela ainda não veio comprimida. | Estável. |
| Prefetch incremental | Só busca o que ainda não está no cache do cliente. Cancela se o link sai da viewport. Repete se o dado foi invalidado. | Menos transferência total, mais requests pequenos. A Vercel considera o trade-off certo para quase todo app. | Reescrito no 16.0 junto com a deduplicação de layout. Não pede config. | Estável. |

### 1.3 Dados

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| Cache de `fetch` | No modelo antigo, `fetch` era memoizado e cacheado por URL. Com Cache Components, `fetch` é dinâmico até estar dentro de `"use cache"`. | Previsível: o que não foi marcado não vaza dado de um usuário para outro. O custo é ter que marcar o que é compartilhado. | A memoização por request (o mesmo `fetch` duas vezes no mesmo render) continua, via cache do React. O cache entre requests só existe dentro de `"use cache"`. | A semântica nova é a do 16 com a flag. Sem a flag, apps antigos ainda podem estar no comportamento do 15. |
| Deduplicação | `React.cache(fn)` memoiza uma função async no render. O Next também deduplica `fetch` idêntico no mesmo request. | Um layout e uma página que pedem o mesmo usuário não batem no banco duas vezes. | `React.cache` é por request, não é cache de aplicação. Não substitui `"use cache"`. | Estável (API do React). |
| Server Actions / Server Functions | Função `"use server"` chamada do cliente como RPC. O formulário funciona sem JS (progressive enhancement). | Tira a camada de route handler para mutação. O id da action vai no POST. | O bundler gera um id e um endpoint Flight. O cliente manda os argumentos serializados. O Next checa origem; o resto (auth, schema, rate limit) é da aplicação. | Estável desde o Next 14. No 16 os textos novos dizem “Server Functions”. |
| `after()` | Agenda trabalho para depois que a resposta (ou o prerender) terminou: log, analytics, flush de trace. | Tira trabalho da latência do usuário. Em serverless, dá tempo de exportar o span antes do freeze. | Não é API de request: chamar `after` não torna a rota dinâmica. Em Server Component não pode ler `cookies()`/`headers()` dentro do callback. Em Route Handler e Server Function, pode. | Estável desde o 15.1 (`unstable_after` no 15.0). |
| `connection()` | Opt-in explícito de “esta hora eu dependo do request”. | Segura um prerender que ia rodar cedo demais, sem marcar a página inteira na mão. | Adiado até haver um request de verdade. Usado quando se quer dinâmico só a partir daquele ponto. | Estável. |
| `unstable_cache` | Cache de função da geração anterior, com chaves manuais. | Ainda aparece em código antigo. | Misturar com `"use cache"` no mesmo fluxo causou o vazamento de dados entre requests do patch de novembro de 2026 (ver seção 4). | Depreciado na prática pelo `"use cache"`. Não usar junto. |

### 1.4 Assets

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| `next/image` | `srcset`, tamanhos, lazy por padrão, `priority` no LCP, placeholder blur, AVIF/WebP. | Menos bytes de imagem e menos layout shift. O otimizador também é superfície de ataque (ver seção 4). | No servidor, o otimizador (sharp) redimensiona e recodifica sob demanda e cacheia. No 16 o TTL padrão subiu de 60 s para 4 h; `qualities` padrão virou `[75]`; o tamanho 16 saiu do `imageSizes`; IP local é bloqueado; no máximo 3 redirects; `src` local com query string exige `images.localPatterns`. | Estável. Os defaults novos são do 16.0. |
| `next/font` | Baixa a fonte no build e serve do próprio domínio. Fallback com `size-adjust` para evitar salto de texto. | CLS menor. Nenhuma request a fonts.google.com no navegador. A fonte do layout raiz é preload em todas as rotas; a de uma página, só nela. | CSS e arquivos entram no output estático. Google Fonts não é pedido em runtime. | Estável desde o 13.2 (`@next/font` foi renomeado). |
| `next/script` | Estratégias `beforeInteractive`, `afterInteractive`, `lazyOnload`, `worker`. | Script de terceiro deixa de competir com a hidratação. | O Next injeta o script na hora certa da vida da página em vez de um `<script>` solto no layout. | Estável. |
| Otimização de CSS | CSS Modules com nome curto em produção (16.4). `experimental.inlineCss` coloca o CSS em `<style>` no HTML. Lightning CSS aparece como opção experimental em canary do 16.2. | Nome curto reduz HTML, CSS e o JS que referencia a classe. Inline corta a waterfall de CSS no primeiro visitante (FCP/LCP). | Inline troca `<link>` por `<style>`. Não existe no dev. É global, não por página. O CSS vai duplicado: uma vez no `<style>` e outra no payload RSC. Em navegação para página prerenderizada o Next volta a usar `<link>` para não duplicar de novo. | CSS Modules curto: estável no 16.4. `inlineCss`: experimental, com bug de tamanho conhecido (issue #95141, 16.3: folha de 155 KB virou dezenas de MB no output porque entrou em cada segmento RSC). |
| Inlining de runtime | O 16.4 coloca o runtime do Turbopack num chunk único compartilhado entre rotas. Export mangling encurta os nomes internos de export. | Menos download e mais cache hit entre rotas. Bundle de produção menor sem mudança de código. | Chunking do Turbopack, não uma diretiva do usuário. | Estável no 16.4, para todo app, sem flag. |
| `optimizePackageImports` | Reescreve `import { X } from 'lucide-react'` para o módulo interno, em vez de avaliar o barrel inteiro. | Dev e build deixam de parsear milhares de reexports. | Config (já foi experimental; muita gente liga para `lucide-react`, `date-fns`, ícones). | Maduro o bastante para estar em guia de produção. Não achei um número oficial de ganho no post do 16.4. |

### 1.5 Cliente

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| `Link` + prefetch | Prefetch ao entrar na viewport (e de novo no hover). No 16.2 aceita `transitionTypes`. | A navegação seguinte já tem o payload. | Layout dedup + prefetch incremental (16.0). Com Cache Components, o default prefetcha o shell; `prefetch={true}` pede o resto. Cancela fora da tela. | Estável. |
| Router cache | Cache no navegador do payload RSC já visto. | Voltar e revisitar não refaz o servidor. | O 16 reescreveu esse cache. Com `"use cache"`, a UI cacheada também fica no cliente durante a navegação. `router.refresh()` pede de novo o que é dinâmico. | Estável, semântica mudou no 16. Não citar TTL antigo de “5 minutos” como se ainda fosse a regra. |
| View Transitions | Anima o elemento que muda entre telas, pela API do browser coordenada pelo React. | Percepção de velocidade. Não reduz TTFB. | React 19.2 expôs; React 19.3 (9 set 2026, empacotado no Next 16.4) estabilizou. `transitionTypes` no `Link` (16.2) chama `React.addTransitionType` para o CSS escolher a animação. | Estável no 16.4 via React 19.3. No 16.0/16.2 era a API nova do 19.2. |
| React Compiler | Memoiza componente, prop e hook no build. Tira `useMemo` / `useCallback` manuais. | Menos re-render no cliente. Não é otimização de SSR. | Plugin Babel no 16.0 (`reactCompiler: true`), não ligado por padrão porque encarece o build. Porta em Rust dentro do Turbopack desde o 16.3 (`experimental.turbopackOxactCompiler`). No 16.4 um fast-check pula arquivo que não precisa, e o compilador não refaz o trabalho ao emitir o Client Component para o SSR. | Opt-in estável (Babel) desde o 16.0. Porta Rust: experimental. |
| `<Activity>` / `useEffectEvent` | Activity esconde UI com `display: none` mantendo estado. `useEffectEvent` tira lógica não-reativa de um effect. | Menos remount ao alternar abas ou painéis. Effects que não re-assinam à toa. | APIs do React 19.2, presentes no App Router do Next 16. | Estável como parte do React que o Next 16 embarca. |

Números do React Compiler em Rust, todos da Vercel, app grande “v0”:

- 16.3: tempo até a página ficar pronta caiu 34% no build frio e 46% no build quente, contra o caminho Babel.
- 16.4: mudanças de alocação no Turbopack reduziram a memória do compilador em 30% e o tempo de compilação dele em 15%. Isso é o compilador, não o app inteiro.

### 1.6 Build

| Recurso | O que faz | Ganho medido (fonte) | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| Turbopack padrão | Bundler em Rust, dev e produção. Webpack ainda existe com `--webpack`. | Vercel, no lançamento do 16: builds de produção 2–5×, Fast Refresh até 10×. Mais de 50% das sessões de dev e 20% dos builds de produção no 15.3+ já estavam no Turbopack antes do default. | Substitui webpack/Babel no caminho feliz. Acha `babel.config` e liga Babel sozinho em vez de recusar o build. | Estável no 16.0. Default sem config. |
| Cache de filesystem no dev | Artefatos do compilador em disco entre reinícios do `next dev`. | Vercel, 16.1: react.dev 3,7 s → 380 ms (~10×) na primeira rota; outro app 3,5 s → 700 ms (~5×); app interno grande 15 s → 1,1 s (~14×). Install ~20 MB menor por causa da simplificação dessa camada. | Ligado por padrão no 16.1. No 16.0 era beta, flag `experimental.turbopackFileSystemCacheForDev`. | Estável desde o 16.1. |
| Cache persistente de build | Build seguinte lê artefato que não mudou. | O post do 16.3 diz “repeat builds can read unchanged artifacts”. Não publica um fator único. | Disco, no mesmo espírito do cache de dev, para `next build`. | Anunciado como parte do 16.3 para todo app. |
| Cache em disco menor | O cache passa a comprimir o grosso com Zstandard e o metadado com LZ4. | 16.4: 20–25% menos espaço, sem config. | Compactação também descarta dado velho com mais agressividade. | Estável no 16.4. |
| Memória do dev | Sessão longa de dev não segura o grafo de tudo que já foi compilado. | 16.3, depois de compilar ~50 rotas: dashboard da vercel.com de 21,5 GB para 2 GB (~90%). Outro app de 4.600 MB, ~82% menor. | Coleta do que não está mais em uso. No 16.4, `experimental.turbopackGc` também limpa o disco. Lazy server HMR: mudança de módulo de servidor só recompila a rota quando alguém pede. | A queda de RAM é do 16.3, sem flag. O GC de disco é experimental no 16.4. |
| Startup do dev | Tempo até a URL responder. | Post oficial do 16.2: “Faster Time-to-URL: ~400% faster startup” e “Faster Rendering: ~50% faster rendering”. O InfoQ reescreve isso como ~87% mais rápido que o 16.1 num app default. Fico com a frase da Vercel. | Não detalham o método no post curto. Tratar como número de marketing com metodologia não publicada neste texto. | 16.2, todo app. |
| Code splitting | Um bundle por rota, mais chunks compartilhados. | O runtime único do 16.4 reduz o que cada rota baixa de novo. | Automático no App Router. | Estável. |
| Tree shaking | Remove export não usado. No 16.2, também em import dinâmico desestruturado. | Sem número oficial isolado. | Melhoria citada no post do 16.2 (“tree shaking improvements”) e no deep-dive de Turbopack dessa release. | Estável. |
| SRI | Hash de integridade nos JS. | Não é velocidade. É segurança do asset. | Anunciado no 16.2 junto com 200+ correções do Turbopack. | Estável no 16.2, segundo o post. |
| Bundle analyzer | UI para ver quem pesa em cada rota. No 16.4: homepage por rota, tabela, diff entre snapshots, filtro do que está no caminho crítico. Skill de agente `next-bundle-optimizer`. | DX de performance: acha o módulo que inflou o JS. | `next experimental-analyze` / guia de package bundling. Experimental no 16.1, ampliado no 16.4. | Experimental, mas é a ferramenta oficial. |
| Worker threads dos loaders | Babel, PostCSS e loader webpack rodam em worker thread em vez de processo separado. | Menos RAM e CPU de tanto processo e socket. Sem número publicado. | `experimental.turbopackPluginRuntimeStrategy: 'workerThreads'`. No Node 24.13.1+ o Next volta para processo filho por um bug do Node (nodejs/node#65100). | Experimental no 16.4. |
| Lazy dynamic import no dev | `import()` do cliente só compila quando o browser pede. | Menos trabalho no primeiro compile. | `experimental.turbopackLazyDynamicImports`. Alguns `next/dynamic` continuam ansiosos. | Experimental no 16.4. |

### 1.7 Deploy

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| `output: 'standalone'` | Copia só o que o file tracing achou, inclusive um recorte de `node_modules`, para `.next/standalone`. | Imagem Docker deixa de carregar o `node_modules` inteiro. Guias de 2026 falam em queda de ~1,1 GB para ~180 MB; esse número é de um artigo de terceiros, não da Vercel. | NFT (Node File Trace) por rota. Edge runtime não entra no trace. No Windows, junction pode gravar caminho absoluto e o output deixa de ser relocável. | Estável desde o Next 12. Continua sendo o caminho de self-host. |
| `output: 'export'` | Site estático em `out/`. Sem servidor Node. | CDN puro, TTFB de arquivo estático. | Qualquer coisa de request (cookie, header, action, ISR, rewrite de proxy) quebra o build ou é ignorada. Imagem precisa de `unoptimized` ou de loader externo. | Estável. Limitado de propósito. |
| Adapters API | Plataforma entra no build e adapta o output (Cloudflare, Netlify, AWS) sem reverse-engineer do `.next`. | É a resposta da Vercel ao OpenNext. | Alpha no 16.0 (`experimental.adapterPath`), RFC em discussão #77740. O release 16.2 no GitHub ainda fala em “experimental routing package for resolving adapter routes”. Não achei um post oficial dizendo que virou estável. | Alpha / experimental. Não tratar como API fechada. |
| Edge runtime | Route ou middleware roda num isolate tipo V8, sem API Node. | Cold start menor na Vercel. Fora dela, o Next emula e às vezes puxa WASM (caso do `resvg` em OG image). | `export const runtime = 'edge'`. `middleware.ts` depreciado continua sendo o caminho Edge. `proxy.ts` é Node. | Estável, e ao mesmo tempo um foco de dor no self-host (seção 4). |
| Cache handler plugável | Dá para trocar o cache de ISR/data por Redis ou equivalente. | Réplicas compartilham invalidação. Sem isso, cada processo tem o seu. | Interface de cache handler. Na Vercel o backend é o deles. No self-host o default é memória + disco. | Estável como extensão. A experiência “funciona igual à Vercel” não é. |

### 1.8 Observabilidade

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| `instrumentation.ts` | Hook `register()` no boot do servidor. Desde o 15 é detectado sozinho, sem flag. | Um lugar só para OpenTelemetry, antes de qualquer request. | Arquivo na raiz (ou `src/`), não dentro de `app/`. `onRequestError` reporta erro de request. | Estável desde o 15. No 16 continua. |
| OpenTelemetry | Spans prontos: request, render de rota App e Pages, `fetch`, route handler, `generateMetadata`, getServerSideProps/getStaticProps, middleware. Atributos `next.route`, se é RSC/prefetch. | Dá para ver se o tempo foi compile, render ou banco, sem instrumento manual. | `@vercel/otel` cobre Node e Edge num `registerOTel`. Span de Server Action existe no conjunto que a documentação descreve como instrumentado. Em serverless, `after(() => provider.forceFlush())` existe porque a função congela antes do batch exporter. | Estável. O SDK não cobre o browser sozinho. |
| Web Vitals | `useReportWebVitals` no cliente para LCP, INP, CLS, FCP, TTFB. | Fecha o loop: o span de servidor não mede LCP. | Hook de cliente. Manda para onde a aplicação quiser (analytics). | Estável. |
| Logs de dev | Cada request mostra tempo de Compile e de Render. O build mostra compile, typecheck, “collecting page data”, static generation. | Acha se a lentidão é o bundler ou o código. | 16.0. No 16.2, log de Server Function no terminal e `next start --inspect` / `--experimental-cpu-prof`. | Estável. |
| Hydration diff no overlay | Mostra a diferença servidor/cliente quando a hidratação quebra. | DX, não runtime. Encurta o bug mais comum de SSR. | 16.2, overlay de erro. | Estável no 16.2. |

### 1.9 DX que muda a velocidade de quem escreve o app

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| Overlay de erro | Erro de build, de runtime e de hidratação no browser, com stack. | Menos ida e volta no terminal. | Dev only. | Estável. |
| DevTools + MCP | Servidor MCP que entrega ao agente: conhecimento de roteamento/cache, log de browser e servidor, stack, rota ativa. | O agente deixa de chutar a semântica de cache. | Anunciado no 16.0. Guia em `/docs/app/guides/mcp`. | Estável como feature de docs/tooling. |
| Typed routes | `Link href` e `router.push` checados contra a árvore de arquivos. | Link quebrado vira erro de tipo. | `typedRoutes: true` (saiu de `experimental`). Gera tipos a partir do filesystem. Não infere locale nem redirect de proxy. | Estável. Ligue a flag. |
| `next upgrade --agent` | O agente recebe o guia, o codemod e os passos de verificação da versão alvo. | Migração de Cache Components deixa de ser leitura de changelog. | 16.4. `experimental.agentUpgrade`: `'security'` (padrão), `'latest'` ou `false`. Skills oficiais para adotar Cache Components e Partial Prefetching. | O comando é do 16.4. O nudge automático é experimental. |
| AGENTS.md e docs em Markdown | `create-next-app` do 16.2 em diante gera `AGENTS.md`. O pacote carrega docs versionados em Markdown para o agente não usar API antiga. | Menos código escrito contra o Next 13. | 16.2, citado no post e no InfoQ. | Estável no scaffolding. |
| Página 500 nova | Error page default redesenhada. | DX. | 16.2. | Estável. |
| Validação de navegação instantânea | Com Cache Components, o dev aponta o código que impede a navegação de ser instantânea. | O cache errado aparece antes do usuário. | Guia “Migrating to Cache Components”. | Estável com a flag. |

### 1.10 i18n

O Pages Router tem `i18n` no config (`locales`, `defaultLocale`, domínios) e faz o prefixo sozinho. O App Router não herdou isso. O caminho documentado é um segmento `[lang]`, dicionário no servidor, e `proxy.ts` para detectar `Accept-Language` e redirecionar. `hreflang` e canonical saem do Metadata API (`alternates.languages`). Bibliotecas de 2026 (`next-intl`, `next-tongue`) ocupam esse buraco e já sabem de `cacheComponents` e de `proxy.ts`.

Consequência de desempenho: cada locale é outra variante de cache. ISR e PPR multiplicam entradas por idioma. Um bug de julho de 2026 (CVE-2026-64642) mostra o outro lado: App Router + Turbopack + um único item em `config.i18n.locales` permitia pular middleware/proxy.

Typed routes não estreitam o param de locale para o union dos idiomas. Isso continua sendo tipo da aplicação.

### 1.11 Metadata e SEO

| Recurso | O que faz | Ganho | Por dentro | Maturidade |
| --- | --- | --- | --- | --- |
| `metadata` / `generateMetadata` | Title, description, canonical, Open Graph, Twitter, robots, ícones, por segmento. O filho herda e sobrescreve. | SEO sem uma lib de `<Head>`. O metadata pode ser adiado e enviado em stream para não segurar o HTML. | Objeto estático ou função async. Tem span próprio no OpenTelemetry (`ResolveMetadata.generateMetadata`). | Estável. |
| `sitemap.ts` | Devolve a lista de URLs. `generateSitemaps` parte em vários arquivos quando passa do limite. | Arquivo grande não entra no HTML da página. | Route especial, cacheada por padrão. | Estável. |
| `robots.ts` | `robots.txt` gerado. | Um arquivo, com as regras de crawl ao lado do app. | Mesmo mecanismo de arquivo especial. | Estável. |
| `opengraph-image.tsx` / `twitter-image` / `icon` | Imagem de OG ou ícone gerados por código (JSX → imagem) ou arquivo estático. | OG sem serviço externo. Em self-host no Node, o caminho WASM já vazou memória (seção 4). | Arquivo de convenção. Servido com hash em produção. Metadata explícita de `openGraph.images` ganha do arquivo. | Estável. O renderer de imagem no Edge emulado não é. |
| JSON-LD | Não tem helper de primeira classe. | Rico para busca. | A aplicação escreve o `<script type="application/ld+json">`. | Responsabilidade do app. |

Streaming de metadata importa para desempenho: título e OG que dependem de banco não precisam atrasar o primeiro byte do body se o Next conseguir mandá-los depois. Não achei um número de TTFB para isso.

---

## 2. Vinext

### O que é

Vinext é um plugin de Vite, da Cloudflare, que reimplementa a superfície de API do Next.js (App Router e Pages Router). Não é um adaptador em cima do output do Turbopack. O comando troca `next` por `vinext`; `app/`, `pages/` e `next.config.js` ficam. O alvo principal de deploy é Cloudflare Workers. Netlify e AWS Lambda entram pelo plugin Nitro do Vite. Há um proof-of-concept na Vercel feito em menos de 30 minutos, citado no post de lançamento.

Pronúncia que eles usam: “vee-next”. Repositório: `github.com/cloudflare/vinext`. Site: `vinext.dev`.

### Como nasceu

Post de 24 de fevereiro de 2026, “How we rebuilt Next.js with AI in one week”. Um engenheiro (diretor da org de Workers) mais modelo, cerca de US$ 1.100 em tokens, primeiro commit em 13 de fevereiro de 2026. No mesmo dia, SSR básico dos dois routers, middleware, server actions e streaming. No terceiro dia, `vinext deploy` com hidratação. No fim da semana, a Cloudflare dizia 94% da superfície do Next 16.

A base não foi reescrita: Vite faz HMR, ESM e o bundle. RSC veio de `@vitejs/plugin-rsc`, que eles mesmos descrevem como cedo. “Algo como 95% do vinext é Vite puro. Roteamento, shims, SSR, RSC: nada disso é específico da Cloudflare.”

Testes no lançamento, segundo o post: mais de 1.700 Vitest e 380 Playwright, incluindo testes portados do Next e da suíte de conformidade do OpenNext. CIO.gov (National Design Studio) já rodava em produção naquela semana, ainda com o aviso “experimental, nem uma semana de vida”.

### O que implementa da API do Next

No lançamento (fev/2026), com a ressalva de cobertura parcial:

- App Router e Pages Router, inclusive híbrido
- RSC e streaming
- Server Actions
- Route handlers e API routes
- Middleware
- Navegação no cliente, prefetch, hidratação
- Cache de ISR depois do primeiro request, com handler plugável (`setCacheHandler`, KV ou R2)
- `revalidatePath` / tags, quando o comportamento bate com o Next (eles escrevem que reimplementar o nome é fácil e acertar o efeito no HTML é o difícil)

No 1.0 (28 de setembro de 2026):

- Os dois routers, com a frase “mais de 99% de compatibilidade de teste nas features mais pedidas, excluindo Cache Components”
- Prerender no build (`generateStaticParams` / `getStaticPaths`), que não existia no lançamento
- ISR de página, revalidação em background e sob demanda, por path ou tag
- `output: 'export'`
- Cache compartilhado entre os routers e os runtimes, mais Workers Cache
- Tracing compatível com o Next, então OpenTelemetry e Sentry existentes continuam; no Workers, entra na observabilidade nativa
- `next/*`: auth patterns, MDX, imagem, fontes, metadata, env
- Dev em `workerd`, não só em Node, então binding (KV, Hyperdrive, imagem, Durable Objects) existe no `dev`
- `npx vinext check` e `npx vinext init` para migrar sem desfazer o projeto Next

O que eles escolheram não perseguir: Cache Components / `"use cache"`. O post do 1.0 diz que a maioria dos clientes entrevistados não usava e não tratava como pré-requisito. Suporte existe, limitado. A matriz de compatibilidade mora em `vinext.dev`.

Um engenheiro da Cloudflare no Hacker News (thread do lançamento) disse com todas as letras que paridade de 100% não é objetivo.

### O que faz diferente

1. **O bundler é Vite, e o de produção rápido é Rolldown (Rust), não Turbopack.** O output do Vite roda em mais de um runtime pela Environment API. `next dev` não tem essa tomada: é Node.
2. **Workers é o caminho feliz, não um adaptador depois do build.** OpenNext, na crítica deles, faz engenharia reversa do output do Next e quebra a cada versão. O Vinext evita essa camada.
3. **Pré-renderização por tráfego (TPR), experimental no lançamento.** Em vez de renderizar 10.000 produtos no build, o deploy consulta a analytics da zona Cloudflare e pré-renderiza só as URLs que recebem tráfego. O exemplo do post (não é um benchmark independente):

   ```
   vinext deploy --experimental-tpr
   TPR: 12,847 unique paths — 184 pages cover 90% of traffic
   TPR: Pre-rendered 184 pages in 8.3s → KV cache
   ```

   O resto cai em SSR e entra no ISR no primeiro hit. Exige site que já esteja atrás da Cloudflare, senão não há analytics. No 1.0 isso evoluiu para “cache warming”: sobe o Worker em 0% do tráfego, pede as páginas contra essa versão, e só então promove. Comando: `npx @vinext/cloudflare deploy --warm-cache`.
4. **Plano gratuito de Workers** como alvo explícito. No X, em 17 nov 2026, gente compara os US$ 20 mínimos da Vercel com uso real de US$ 3–4 e diz que está experimentando Vinext por isso. Isso é custo, não latência, mas é o motivo público de migração.
5. **Imagem.** Não otimiza no build. Remota: `@unpic/react` (vários CDNs). Local em produção: endpoint que usa o binding de Images da Cloudflare. `runtime` e `preferredRegion` são lidos e ignorados, porque só existe um ambiente.

### Números publicados

Não são a mesma medição. Não some.

**Build, app de 33 rotas, CI do GitHub, fev/2026.** Typecheck e ESLint desligados no Next. `force-dynamic` para o Next não gastar tempo pré-renderizando. Mede compilação e bundle, não serviço. Fonte: post de lançamento e `benchmarks.vinext.workers.dev`.

| Framework | Build (média) | JS do cliente, gzip |
| --- | --- | --- |
| Next.js 16.1.6 (Turbopack) | 7,38 s | 168,9 KB |
| vinext (Vite 7 / Rollup) | 4,64 s (1,6×) | 74,0 KB (56% menor) |
| vinext (Vite 8 / Rolldown) | 1,67 s (4,4×) | 72,9 KB (57% menor) |

**Checagem independente de um app de 1 rota** (`h1n054ur/vinext-starter`, comparado ao post da Cloudflare): JS gzip 165,2 KB (Next) contra 71,6 KB (vinext), cerca de 57% menor, confirma a ordem de grandeza do bundle. Build: Next 2,79 s, vinext 3,40 s. O ganho de build não apareceu com uma rota. O autor conclui que o ganho de build deve crescer com o número de rotas. Não há Rolldown nesse teste.

**Dashboard contínuo, commit `756d7ee`, 24 jul 2026** (ainda antes do 1.0). Outra fixture, números diferentes, por isso o bundle do Next aqui é 185 KB e não 169 KB:

| | Build | JS cliente gzip | Dev cold start | RSS de pico |
| --- | --- | --- | --- | --- |
| Next.js (Turbopack) | 4,23 s | 185,6 KB | 2,35 s | 608 MB |
| vinext (Vite 8) | 2,88 s (1,5×) | 132,4 KB (29% menor) | 2,79 s (1,2× mais lento) | 823 MB |

Nesse corte o Vinext constrói mais rápido e o bundle é menor, mas o dev frio é mais lento e o processo usa mais RAM. Não dá para citar “4× e 57%” como se fosse o estado de julho.

**Runtime, Vinext 1.4, 28 out 2026.** Clone do Hacker News contra a versão Next do mesmo app (suíte `solid-server-component-benchmarks`) e o playground do App Router. Máquina compartilhada, load average 4,7–7,4, servidores intercalados. Tempo de script: Chromium headless, CPU 4× mais lento, mediana de 8 cargas. Lighthouse: mediana de 5 runs mobile.

| | Vinext 1.3 | Vinext 1.4 | Next.js |
| --- | --- | --- | --- |
| CPU de servidor por request | 54,4 ms | 31,1 ms | 33,7 ms |
| Throughput | 16,3/s | 22,9/s | 21,3/s |
| Tempo de resposta mediano | 480,8 ms | 343,9 ms | 372,1 ms |
| RAM de pico | 744 MB | 673 MB | 689 MB |
| Tempo de script no load | 193 ms | 143 ms | 150 ms |
| Lighthouse mobile | 81 | 88 | 87 |

Leitura honesta: no 1.4 eles ficaram um pouco à frente do Next nesse app, nesse hardware ruidoso. Não é uma vitória de ordem de grandeza. O salto grande foi do 1.3 para o 1.4 deles mesmos (−43% de CPU, −26% de script).

**Typecheck do repositório vinext**, citado no X em 19 nov 2026 a partir das notas do Vite+ 1.7.0 (17 nov): `vp check` no repo do vinext caiu de 4,73 s para 2,20 s (−53%) e a RAM de pico de 5,09 GiB para 1,97 GiB (−61%), com `tsrs` (porta em Rust do TypeScript 7, alvo 7.1.0-beta). Número do mantenedor do Vite+, uma máquina (M4 Max), mediana de 10. Não é runtime do app.

### Limitações conhecidas

- Paridade total não é meta. No HN, o comportamento de formulário foi citado como diferente do Next. Cedo, o “hello world” quebrou (issue #22, discutida na thread de 540 pontos).
- `"use cache"` / Cache Components: suporte limitado ainda no 1.0. Quem adotou o modelo que a Vercel quer tornar padrão no Next 17 não migra limpo.
- No lançamento, não havia prerender no build. Isso foi fechado no 1.0. TPR/cache warming depende da Cloudflare.
- Servidor de produção Node (`vinext start`) é menos completo que o deploy em Workers. Para um framework que promete “rodar em qualquer lugar”, o caminho Node é o segundo.
- Imagem, `runtime`, `preferredRegion`: ver acima.
- O próprio post do lançamento pede cautela para produção. Sete meses depois o 1.0 diz que clientes de tráfego alto usam. Não há número público de request/s de produção.
- Manutenção: um agente lê o canary do Next toda manhã e abre issue; a suíte do Next roda de noite contra o Vinext. Isso é processo, não garantia. A comunidade no HN perguntou quem sustenta um fork de API escrito por modelo.

### O que o X e o HN disseram

- HN do post original: `news.ycombinator.com/item?id=47142156`, 540 pontos, 236 comentários (capturado na busca; a página lista essa contagem). Críticas que se repetem: “drop-in” contra “paridade não é meta”; servidor Node de segunda classe; medo de código que só o modelo entende; admiração por ter passado numa suíte grande.
- Thread do 1.0 no HN (`item?id=49882760`) estava quase vazia dois dias depois do post: 4 pontos, 1 comentário. O barulho foi no lançamento, não no 1.0.
- X em novembro de 2026: o projeto continua sendo citado como a alternativa “Next em Vite / Workers”, inclusive em listas de bibliotecas em alta (2,4× na semana, fonte AgentGid, sem metodologia). Não achei thread técnica nova com benchmark além do que os blogs já publicam.

---

## 3. O que vale copiar dos outros

Um parágrafo por item. Versões checadas em fonte de 2026; onde a fonte é secundária, está dito.

**React Router 8 (framework mode).** Lançado em 17 de junho de 2026. O modo framework nasceu no v7: plugin Vite, rotas com tipo, code splitting, SPA ou SSR ou estático por configuração, loader e action em `Request`/`Response`. O v8 exige Node 22.22+, React 19.2.7+, Vite 7+, e é ESM-only. RSC está em preview; o relato de julho/2026 (Qiita, secundário) diz que não é para produção. O v8.5 (por volta de outubro, newsletter da Remix) deprecia as view transitions próprias em favor do `<ViewTransition>` do React, e adiciona um modo instável “API-only”: HTML estático na CDN e um servidor só para loader, action e revalidação. Última tag vista no GitHub: v8.5.2, 20 nov 2026. O v6 e o Remix v2 foram marcados EOL no v8. Por que importa: é o modelo “web platform, sem cache mágico”, e o oxact já se parece com ele (loader em `page.server.ts`, action, SSR escolhido por rota). O modo API-only é a separação que um binário Rust faz bem: estático na frente, RPC atrás.

**TanStack Start.** Router com tipo de ponta a ponta (path, param e search param). Server functions explícitas (`createServerFn`), não `"use server"`. SSR com streaming, e por rota dá para desligar SSR ou servir só dados. RSC experimental e opt-in. A comparação oficial, revisada em 11 de setembro de 2026, usa Next 16.3 e React Router 8.3 como colunas. Em julho/2026 um panorama secundário ainda o chamava de RC; em novembro a ServiceStack já entrega template de produção. Não achei a data do 1.0 estável, então não afirmo GA. Por que importa: o tipo da rota e a server function com validador são o que tira uma classe inteira de bug sem pagar o modelo de cache do Next. O oxact já tem policy obrigatória na action; falta o equivalente no loader e no `Link`.

**Astro (islands, server islands, content collections).** HTML estático por padrão, zero JS até um componente marcar `client:load` / `client:visible` / `client:idle` / `client:only`. Islands hidratam sozinhas. Server islands (a partir do 4.12, consolidadas no Astro 5) fazem o inverso do PPR com outro nome: a página é estática e um buraco é renderizado no servidor por request, com `server:defer`. Content collections / content layer tipam Markdown e dados locais no build. Por que importa: o `hydrate = false` do oxact já é a ilha de tamanho zero. O próximo passo que o Astro prova é automático: detectar o que não precisa de JS, e um buraco dinâmico dentro de página estática sem ligar hidratação na página toda. Content collections são o caminho de site de conteúdo, que não precisa de React 19 no servidor.

**Qwik (resumability) e Qwik 2.0 RC.** Não hidrata. O HTML leva o estado e a referência do listener; o JS do handler só baixa no evento. O RC 2.0 (`@qwik.dev/core@2.0.0-rc.0`, 1º out 2026) troca os comentários HTML (`<!--qv-->`) por dois blocos de script no fim do documento. Streaming fora de ordem é experimental (`<Pending>` / `<Catch>`). Números deles no js-framework-benchmark, média geométrica contra vanilla, maior é pior: Qwik 2.0 RC 1,23×, Vue 3.5 1,25×, Angular 22 1,42×, React 19 com compiler 1,53×, Qwik 1 2,59×. São runs internas; o InfoQ de 17 nov 2026 repete e avisa para rerodar. Um walkthrough da Classmethod no mesmo app: 60 comentários HTML viraram 0, o JS antes de interagir caiu de 59 KB para 9 KB, e o bundle total cresceu. Por que importa: é o extremo oposto da hidratação do React. Para o oxact, a lição prática não é reescrever o runtime; é o que o `hydrate = false` já começa, mais adiar o JS de interação. Copiar resumability dentro de React não cabe: o React hidrata por desenho.

**SolidStart.** Solid não tem virtual DOM: o sinal atualiza o DOM direto. SolidStart é o meta-framework (Vite, rotas em arquivo, server functions, SSR em streaming). Um panorama secundário de 2026 fala em SolidJS 2 no primeiro trimestre, com `createAsync` e `useAction`; não abri o blog oficial, então fica como rumor datado. Por que importa: a reatividade fina ganha atualização, não o primeiro byte. O primeiro byte de um app React continua dominado por SSR, cache e tamanho de HTML. SolidStart é argumento para não perseguir “reactivity mais rápida” antes de cache e de menos JS.

**Waku.** React com RSC de verdade, de propósito mínimo. A tabela deles, revisada em julho de 2026: RSC estável, página estática com região dinâmica estável, cache gerenciado pelo framework ausente de propósito, adapters de deploy estáveis. Comparado ao Next, eles recusam o modelo de cache. Por que importa: mostra que RSC não obriga Cache Components. Dá para ter server component e deixar o cache na mão de quem opera (CDN, `Cache-Control`, o moka do oxact). É o desenho mais próximo de “RSC sem a complexidade que a seção 4 lista”.

**Remix 3.** Estável por volta de 1º de outubro de 2026 (newsletter #47, Remix Jam). Não é React. Um pacote só, sem dependência externa: router, modelo de componente, assets, testes. Componente fica no servidor, a menos que seja marcado como island. 3.1 e 3.2 (novembro de 2026) acrescentam prefetch de link e CSP. A Shopify Editions foi construída nele, segundo a newsletter de 17 nov 2026. A Marmelab (12 nov 2026) refez o mesmo site em Remix 3 e em TanStack Start: páginas rápidas, ecossistema fino, e a recomendação deles para time React continua sendo TanStack Start. Por que importa: a indústria que inventou o loader/action do React agora aposta em “HTML no servidor, JS só na ilha” fora do React. Confirma a direção do `hydrate = false` e do cache de fragmento, e avisa que um framework React não precisa virar outro modelo de componente para ganhar.

**Fresh (Deno).** Framework de islands em Preact, no Deno. Por padrão a página é HTML; só a ilha vai JS. Relato de setembro de 2026 (Kanopy Labs, secundário): Fresh 2 no começo de 2026, ilhas compartilham estado com Preact Signals, deploy pensado para Deno Deploy. Por que importa: o mesmo desenho do Astro, com um runtime que não é Node (permissões, TypeScript nativo). O paralelo com o oxact é o binário que já inclui o servidor. Não copiaria Preact; copiaria “a ilha é a exceção, declarada”.

**Hono.** Framework mínimo em padrões web (`Request`/`Response`), com adapter para Workers, Deno, Bun, Node. JSX próprio com `renderToString` e `renderToReadableStream`, e um streaming com fallback no estilo Suspense (o marcador é um `<template>` trocado depois). Não é meta-framework React. Linha 4.x; o JSR mostrou 4.13.19 recentemente. Por que importa: o tamanho. Um servidor de borda que faz streaming de HTML sem carregar o React. Para rotas que o oxact já serve como HTML puro, um caminho que nem sobe o V8 é o limite lógico. Hono também mostra JSX de servidor com streaming sem Flight e sem RSC, logo sem a classe de bug do React2Shell.

**Bun (`bun build`, `Bun.serve`).** Runtime com bundler, servidor HTTP e package manager. `Bun.serve` fala Fetch API. O bundler emite ESM. Bytecode de ESM, segundo comparação de runtimes de 20 nov 2026: a linha 1.3 compilou bytecode ESM e o 1.4 saiu em 20 ago 2026; `bun build --compile --bytecode` embute o bytecode no binário. Por que importa: é o concorrente direto de “JS rápido sem Node”. O oxact já mede contra Bun puro e ganha nas páginas do próprio benchmark. O que ainda vale olhar é o bytecode cache como ideia (o snapshot do V8 do oxact é o primo mais forte) e o `Bun.serve` como piso de overhead de HTTP. Não há número novo de req/s do Bun nesta pesquisa além do que o próprio oxact já publicou.

**Rspack / Rsbuild.** Rspack é bundler em Rust compatível com webpack (plugins, loader). Rsbuild é a camada de cima, com defaults e build de biblioteca. Relato secundário de 2026: Rsbuild 2.0 em abril, patches 2.3.x em outubro e novembro. SSR não vem pronto: são dois environments, `web` e `node`. Por que importa: é a prova de que Turbopack não é o único bundler Rust, e de que compatibilidade com webpack ainda segura migração de app antigo. Para o oxact o bundler já é Vite/Rolldown. Rspack entra na conversa só se alguém pedir “webpack config existente tem que funcionar”. Rsdoctor, do mesmo grupo, é o analyzer que vale conhecer ao desenhar o do oxact.

**Leptos.** Full-stack em Rust. Sinal fino, não virtual DOM. Server functions `#[server]` (isomórficas: a chamada parece local, o corpo só existe no servidor). Streaming de HTML in-order e out-of-order via `<Suspense>`. Islands desde o 0.5: o `#[component]` roda no servidor, a menos que vire ilha; filho e prop passam para a ilha sem entrar no WASM. O guia oficial usa um demo com cerca de 50% menos WASM e lembra o “double data”: o mesmo dado no HTML e de novo no JSON de hidratação. Linha 0.8 estável (0.8.7 em 16 fev 2026) e 0.9 em RC (0.9.0-rc1 em 31 out 2026, `leptos_server` no lib.rs). Por que importa: é o que um framework Rust “de verdade” oferece no lugar de embutir o V8. O oxact apostou em React no V8 para ganhar o ecossistema. As ideias que atravessam são: server function que não vai para o cliente (já feito), ilha que não entra no bundle do cliente (parcial, via `hydrate = false`), e não serializar o dado duas vezes. O aviso de segurança do próprio ecossistema Leptos serve igual: server function é endpoint público.

**Dioxus.** UI Rust no estilo React, para web, desktop e mobile. Fullstack reusa server functions no espírito do Leptos. A própria comparação publicada junto do Leptos diz que o Dioxus não tem o mesmo foco em streaming de HTML e em WASM pequeno; o forte é o binário nativo fora do browser. Um panorama de maio de 2026 (secundário) citava Dioxus 0.6 e Leptos 0.7; a linha do Leptos andou para 0.8/0.9 desde então, então não trago a versão do Dioxus como atual. Por que importa: se um dia o oxact quiser UI nativa, o caminho é outro projeto. Para SSR web, Leptos é o referência, não Dioxus.

---

## 4. Dores do Next.js onde dá para ganhar

### 4.1 O cache mudou três vezes e ainda assusta

- App Router no 13/14: `fetch` cacheado por padrão. Quem não pedia `cache: 'no-store'` servia dado velho.
- Next 15: dinâmico por padrão. Quem dependia do cache implícito quebrou.
- Next 16: `"use cache"`, `cacheLife`, `cacheTag`, PPR, e as configs `dynamic` / `revalidate` / `fetchCache` deixam de valer quando a flag liga.
- Next 16.4: esse modelo é o recomendado. Next 17: vira o padrão.

A Cloudflare, no post do Vinext 1.0, diz que a maioria dos times com quem falou não usava Cache Components e não via isso como condição para sair do Next. Ou seja, a feature central de desempenho de 2026 ainda não é o que a base instalada adotou, e mesmo assim o 17 vai torná-la default.

O patch de novembro de 2026 é o custo dessa complexidade. Next 16.4.5 e 15.5.29 fecham sete avisos, um alto e seis médios. O alto (GHSA-mfr8-8qww-v76h) mistura `unstable_cache` com `"use cache"`: no preenchimento a frio, uma chamada concorrente pelo caminho antigo pode ler o resultado de outro request. Não é RCE. É vazamento entre usuários, inquilinos ou idiomas. Fonte: relato de 7 nov 2026 em reactlibraries.com, que aponta o advisory. Não li o texto do GHSA na íntegra.

Ganho possível: um cache com três estados visíveis (HIT, STALE, MISS), tag, e a regra já usada no oxact de não cachear resposta de quem tem sessão. Isso é mais fácil de explicar do que `cacheLife` + `updateTag` + `refresh` + `revalidateTag(tag, profile)` + `unstable_cache`.

### 4.2 Lock-in na Vercel, e o self-host que não fecha

O sintoma está no próprio discurso da Cloudflare (24 fev 2026): o toolchain é próprio (Turbopack); levar o output para Workers, Netlify ou Lambda é remoldar artefato; OpenNext faz isso e quebra entre versões; `next dev` só roda em Node, então binding de plataforma não existe no dev. A Adapters API, resposta oficial, ainda estava alpha no 16.0 e experimental no registro do 16.2.

O que na prática só fica bom na Vercel:

- Otimizador de imagem e o renderer de OG, quando o runtime Edge não é o da Vercel.
- Cache de ISR compartilhado entre regiões, sem o time escrever um cache handler.
- Middleware/edge de verdade, em vez da emulação.
- Observabilidade pronta. Fora, é `@vercel/otel` mais um collector, e `after()` para dar tempo de flush.

Preço entra na conversa pública. Em 17 nov 2026 um autor no X descreve um site de US$ 3–4 de uso preso no plano de US$ 20 por causa de fluid compute, e diz que está testando Vinext. Não é benchmark. É motivo de troca.

`output: 'export'` não é self-host de app: corta SSR, ISR, actions e qualquer leitura de request. `output: 'standalone'` é o caminho real, e o tracing pode levar minutos (um relato de 13 nov 2026, Superblog: “Collecting build traces” 115–133 s num runner ARM, deploy inteiro de 14,5 min para 5 min depois de tirar o build da máquina pequena e cachear `node_modules` e `.next`).

Ganho possível: o binário único que o oxact já tem, sem `node_modules`, sem sharp, sem file trace. O que falta para o argumento ficar completo é um modo estático exportável e um adapter honesto para quem quiser CDN na frente, sem prometer a API inteira do Next.

### 4.3 Build lento

Mesmo com Turbopack padrão, o build de produção ainda inclui typecheck, tracing, geração estática e otimização de página. O número de marketing (2–5× contra webpack) não é “segundos” para um app com milhares de URLs: o prerender escala com a quantidade de páginas. A Cloudflare usa isso como motivo do TPR e cita, como ilustração, sites com build de 30 minutos. Não achei a planilha dessa frase; é argumento deles.

O dashboard do próprio Vinext em julho mostra que a vantagem de build encolheu para 1,5× numa fixture mais nova, e que o dev frio do Vinext era pior. Então “Vite é sempre mais rápido que Turbopack” também é falso. O fato que sobra: os dois ainda são ferramentas Node por baixo do bundler Rust, e os dois ainda pré-renderizam no CI se você pedir.

Ganho possível: não pré-renderizar o que não tem tráfego (a ideia do TPR, sem precisar da analytics da Cloudflare: log de acesso do próprio binário) e não pagar typecheck dentro do bundler.

### 4.4 Memória alta em produção

Casos com link, não um único bug:

- Issue vercel/next.js#94919 (17 jun 2026): a árvore RSC fica retida por request, heap sobe e não volta depois do GC. O relato mínimo vai de 46 para 92 MiB de heapUsed e de 564 para 1.415 MiB de RSS em 12 rodadas de cliente que desconecta. Em produção, página pesada ~2 MiB por request, página leve estável. Não é exclusivo de `standalone`.
- Discussion #88603 (jan 2026): OOM com 16.1 em Docker/Kubernetes. As respostas misturam causa de app (`connection()` no layout, healthcheck) e causa de framework. Não dá para cravar um leak só com a discussão.
- firebase/apphosting-adapters#690 (set 2026): com `cacheComponents`, o ISR grava em disco; no Cloud Run esse disco é RAM. A instância morre por limite de memória com o heap do Node longe do teto. `experimental.isrFlushToDisk: false` zera os arquivos e a página continua vindo do cache em memória. Mediram 864 arquivos / 70 MB em 90 s de tráfego de crawler, localmente.
- Março de 2026, Siddarth Kumar: `export const config = { runtime: 'edge' }` numa rota de OG, em Node comum, cai no `@resvg/resvg-wasm` e a memória WASM não volta. 4,4 GB em três minutos de teste de carga; ele descreve o vazamento como 1,8 GB no título e o pico de 4,4 GB no corpo. Tirar a linha troca para o renderer Node.
- 16 nov 2026, no X (@l0gicgate): 38 cópias de um chunk de 11 MB no `.next/server`, boot de 1,6 GB para 880 MB ao fundir rotas. No mesmo fio ele corrige: a causa que reproduziu foi import circular, não algo que o framework possa canonizar sozinho. O Tim Neutkens perguntou se era `runtime = 'edge'`. Fica o sintoma (chunks duplicados custam RAM no boot), não a culpa automática do Turbopack.

Ganho possível: o oxact já limita heap, mata isolate e não promove lixo entre renders. O número interno (0,45 GB com 8 threads contra 3,2 GB do Next no mesmo benchmark) é o argumento, desde que o benchmark continue público. O buraco é cache entre réplicas (Redis ainda não existe) e o teto do V8 dentro do binário.

### 4.5 Self-host é um projeto, não um `docker run`

Lista curta do que os relatos de 2026 ainda acertam no pé:

- `HOSTNAME=0.0.0.0` no standalone, senão o Node escuta só em localhost dentro do container. O Superblog quebrou um deploy exatamente na forma do `CMD`.
- `sharp` some do tracing e imagem devolve 500.
- Build na VPS de 1 GB morre por OOM. O build precisa de outra máquina.
- ISR em filesystem que é RAM (acima).
- `inlineCss` duplica a folha em cada segmento RSC. Issue #95141: 60 páginas minúsculas e 155 KB de CSS viraram 69 MB em `.next/server/app` no 16.3 canary; num site de ~700 páginas e 172 KB de CSS, ~205 MB dos 453 MB eram cópia. Mover o CSS para um layout aninhado piorou (453 → 868 MB).
- OG no runtime errado (acima).

Nada disso é “Next não serve fora da Vercel”. É “o caminho feliz não é esse, e cada um descobre sozinho”.

### 4.6 Vulnerabilidades: o servidor de JS é a superfície

**React2Shell, CVE-2025-55182, 3 dez 2025.** CVSS 10. Desserialização insegura do protocolo Flight em `react-server-dom-webpack`, `react-server-dom-parcel` e `react-server-dom-turbopack` 19.0.0, 19.1.0, 19.1.1 e 19.2.0. Um POST sem autenticação para uma Server Function executa código. App Router do Next é vulnerável na configuração padrão. CVE-2025-66478 foi tratado como duplicata. Correção no React 19.0.1 / 19.1.2 / 19.2.1 e nas linhas do Next 15 (15.0.5, 15.1.9, 15.2.6, 15.3.6, 15.4.8, 15.5.7) e 16.0.7. PoCs públicos em 4 dez 2025, exploração em massa, entrou no catálogo KEV da CISA em 5 dez 2025. Em dezembro ainda saíram CVE-2025-55183 e CVE-2025-55184 (e um follow-up de DoS) no mesmo código, sem RCE. Fontes: VulnCheck (3 dez 2025), JFrog (atualizado 9–12 dez 2025), advisory do React.

**Bypass de middleware, CVE-2025-29927.** O middleware confiava no header interno `x-middleware-subrequest`. Quem mandava o header pulava o middleware, inclusive checagem de auth. Segue citado em campanha ativa em novembro de 2026 (React2STEAL varre esse CVE e o React2Shell juntos). Não reabri o advisory original nesta pesquisa; a descrição do header é a que a campanha e os writeups repetem.

**Julho de 2026, post oficial do Next.** 16.2.11 e 15.5.21.

- CVE-2026-64641, alto: Server Actions no App Router, request fabricado come CPU e trava o processo (DoS).
- CVE-2026-64642, alto: bypass de middleware/proxy em App Router buildado com Turbopack quando `config.i18n.locales` tem um único locale.

**14 out 2026, patch fora de banda. Next 16.4.1 e 15.5.28.**

- GHSA-xqc2-xf4c-x3h3 (depois CVE-2026-126187), CVSS v4 9,5: RCE não autenticado no Flight quando a resposta carrega vários typed arrays e um valor controlado pelo atacante. No Next, o caminho descrito é `"use cache"` devolvendo typed arrays. Afeta Next 16.0.0 até 16.4.0. Não é o React2Shell de novo: o patch de dezembro de 2025 não cobre este. Corrigido nos pacotes `react-server-dom-*` 19.0.9 / 19.1.10 / 19.2.9 / 19.3.1. Subir só o pacote `react` não adianta, porque o Next embute a cópia. Fonte: Upwind (8 nov 2026) e ThreatDefence (9 nov, atualizado 21 nov 2026). Este segundo texto diz que há exploit público e corrige a severidade de outros itens de novembro para média no GitHub.
- CVE-2026-96889, alto/crítico conforme a fonte (7,8 no CVSS v3 do librsvg numa tabela; 9,5 no v4 em outro relato): otimizador de imagem via SVG, em Linux com glibc, biblioteca upstream (sharp / librsvg). Next 10 até 15.5.27 e 16.0.0 até 16.4.0. Corrigido em 15.5.28 / 16.4.1 ou sharp 0.35.5.

**Novembro de 2026.** 16.4.5 / 15.5.29, o vazamento de cache da seção 4.1, mais seis médios. ThreatDefence (21 nov) diz que os itens de 3 de novembro são médios no GitHub, não altos. Há divergência entre o relato de 7 nov e a correção de 21 nov; o que não diverge é: tem patch, e o cache novo é a área quente.

Ganho possível, e é o mais claro de todos: o oxact já não desserializa action dentro do JS como primeira linha. O portão (tamanho, CSRF, action conhecida, sessão, policy, rate limit, JSON Schema) roda em Rust antes. RSC com Flight reabriria exatamente a classe React2Shell / GHSA-xqc2. Se RSC entrar, o decoder do payload não pode ser “o React confia”. O otimizador de imagem em processo, com SVG, é outra lição: melhor um proxy para um serviço de imagem, ou nem oferecer SVG, do que embutir sharp/librsvg no binário.

---

## 5. Técnicas de desempenho em servidor de SSR

O que está maduro em novembro de 2026, e o que o oxact já faz. Sem número quando a fonte não trouxe.

| Técnica | Efeito | Como funciona | Estado |
| --- | --- | --- | --- |
| Cache de HTML na borda | O request nem chega no SSR. É o maior ganho disponível. | CDN guarda o HTML com `Cache-Control` / `s-maxage` / `stale-while-revalidate`. Invalidação por tag ou por path (Surrogate-Key, Cache-Tag da Cloudflare, ou o purge da aplicação). PPR e ISR existem para aumentar a fração da página que pode ir para esse cache. | Maduro. Todo CDN sério. O TPR/cache warming do Vinext é “encher esse cache antes do tráfego”. |
| Early Hints (103) | O browser começa a buscar CSS, fonte e JS antes do HTML terminar. | O servidor, ou o CDN, manda `103 Early Hints` com `Link: rel=preload` enquanto a origem ainda renderiza. RFC 8297. Cloudflare e outros CDNs geram isso sem o app saber. | Maduro na borda. Pouco framework faz sozinho, porque o TTFB do SSR costuma ser o que se quer esconder. Vale no oxact se o shell estático sair na hora e o dado vier depois: o 103 pode antecipar o CSS do shell. |
| Streaming SSR | TTFB baixo com corpo que continua. | A resposta começa no shell e os Suspense entram na mesma conexão. Out-of-order (Qwik 2 experimental, Leptos, React) manda um buraco e substitui depois; in-order espera a ordem. | Maduro no React 19. O oxact já faz. O que os outros acrescentam é escolher a ordem e não segurar o resto por um buraco lento. |
| Compressão brotli e zstd | Menos bytes no fio. Brotli ganha em texto (HTML, CSS, JS). Zstandard é mais rápido para comprimir na hora e já é o que o Turbopack usa no cache de disco (16.4). | Pré-comprimir no build (`Content-Encoding: br` + `Vary`) tira o custo do request. Comprimir na hora custa CPU e pode perder para pré-compressão em asset imutável. zstd como `Content-Encoding` depende de negociação; não assumir que todo browser manda `zstd` sem checar o `Accept-Encoding`. | Brotli maduro. O oxact já pré-comprime brotli q11 e gzip e guarda página de ISR comprimida. zstd no fio: não confirmei suporte padrão dos browsers nesta pesquisa; no disco de build, a Vercel já usa. |
| Pré-compressão de assets | O request de `/assets/*` não comprime nada. | Arquivo `.br` e `.gz` ao lado do original, escolhidos por `Accept-Encoding`, com `Cache-Control: immutable` quando o nome tem hash. | Maduro. Já está no oxact. |
| HTTP/3 (QUIC) | Menos penalidade de perda de pacote e handshake mais curto em rede ruim. Não muda o tempo de render. | UDP, 0-RTT em reconexão, sem head-of-line blocking do TCP. Costuma ser terminado no CDN, não no processo do SSR. | Maduro na borda. Um binário atrás de um reverse proxy ganha isso sem implementar QUIC. Implementar QUIC dentro do hyper é projeto à parte; não é o que move req/s em LAN. |
| Render em Workers / isolates | Cold start de função some quando o isolate já está quente. O limite é CPU por request e a API, não a RAM de um Node. | workerd sobe um isolate V8 por request ou reusa. Sem `node_modules` local, sem sharp nativo. O Vinext aposta nisso. | Maduro na Cloudflare. O modelo mental é o mesmo do pool de isolates do oxact, com outra forma de hospedar. |
| Snapshot do V8 | O processo não avalia React e o app em todo boot. | `v8.startupSnapshot` / snapshot de contexto: o heap já tem o JS compilado e os módulos avaliados. O oxact mede 4 isolates em 12 ms a partir do snapshot. | Maduro no V8. Node tem snapshot de build; Deno também. É vantagem que Workers não publica do mesmo jeito (o isolate deles é outro produto) e que Bun cobre por outro caminho (bytecode). |
| Bytecode cache | Pula o parse na próxima execução. | V8 Code Cache, ou `bun build --compile --bytecode` (ESM bytecode no binário, linha Bun 1.3/1.4). Não substitui snapshot: snapshot restaura o heap, bytecode só acelera o compile. | Maduro. Para o oxact o snapshot já cobre o boot. Bytecode ajudaria se algum caminho ainda avaliasse JS frio por request. Hoje o desenho evita isso. |
| Speculation Rules API | O browser pré-renderiza ou prefetcha a próxima página, de verdade, inclusive a execução. | JSON em `<script type="speculationrules">` com `prerender` ou `prefetch`, por lista ou por seletor (`where href_matches`). Chrome e derivados. Pode desperdiçar CPU e banda se a regra for larga. Respeita `Cache-Control` e não prerenderiza o que não for seguro. | Maduro no Chromium. Não achei, nesta pesquisa, uma flag oficial do Next 16 que emita speculation rules. O prefetch do Next é o mecanismo deles, via RSC, não este. Dá para acrescentar no HTML do oxact sem framework. |
| bfcache | Voltar no histórico restaura a página inteira, inclusive JS, sem novo SSR. | O browser congela a página se ela não usar `unload`, não tiver `Cache-Control: no-store` à toa, e não segurar conexão de um jeito que invalide o cache. `pageshow` / `persisted` avisam que voltou do bfcache. | Maduro. Um header agressivo de “não cachear HTML dinâmico” mata o bfcache sem querer. Vale testar as páginas logadas: HTML dinâmico pode ser `no-store` e ainda assim o bfcache funciona em vários browsers se a página não for descartada por outro motivo. Não medi isso aqui. |
| `fetchpriority` e preload | O LCP (imagem, fonte, CSS) não espera a descoberta tardia. | `<link rel="preload">`, `fetchpriority="high"` na imagem do LCP, `low` no que é abaixo da dobra. Early Hints carregam a mesma lista antes. | Maduro. `next/image` com `priority` e `next/font` fazem isso. O oxact já manda preload dos chunks de CSS da rota. Falta o equivalente para imagem de LCP quando existir um otimizador, ou mesmo sem ele. |
| TCP_NODELAY | Tira o atraso de Nagle em resposta pequena. | Desliga o agrupamento de pacotes TCP. O oxact mediu p99 de 44 ms para 9 ms. | Já feito. Cito para não “descobrir” de novo. |
| Backpressure e abort | Cliente lento ou desconectado não enche buffer nem segura isolate. | Stream com highWaterMark. Cancelar a renderização no `abort` da conexão e no timeout. | Já feito no oxact. A issue #94919 do Next é o que acontece quando o cancelamento não solta a árvore RSC. |
| Cache de fragmento | Um pedaço de HTML é reusado mesmo quando a página em volta é personalizada. | O PPR faz isso no modelo do Next, com `"use cache"` em volta de um Suspense. O `<Cached>` do oxact faz com a sessão ainda presente, o que o ISR do oxact recusa (não cacheia página de quem está logado). | Os dois desenhos. O do oxact é mais simples de explicar e já mede 10× na página pesada do benchmark interno. O do Next é mais fino (por componente, com tag e com prefetch parcial). |
| Deduplicação de prefetch / layout | Não baixar o layout 50 vezes. | Next 16. Ver seção 1.2. | Vale copiar a regra, não o protocolo Flight: um prefetch de navegação no oxact pode pedir só o que a rota ainda não tem em cache no cliente. |
| CSS crítico inline, com teto | Primeiro visitante não espera o arquivo de CSS. Visitante que volta quer o arquivo cacheado. | Inline do CSS pequeno do shell; `link` para o resto, com hash. O `inlineCss` do Next mostra o failure mode: inline global, duplicado no payload de cada segmento, output que cresce com páginas × tamanho da folha. | A técnica é madura. A implementação do Next 16.3/16.4 ainda é experimental e fácil de estourar disco. Se o oxact for fazer, limitar por tamanho e nunca copiar a folha para dentro de cada payload de navegação. |
| Pool de isolates e afinidade de HTTP | Menos troca de thread e menos isolamento cruzado. | Um isolate V8 por núcleo, HTTP na mesma thread quando isso ganha (o oxact mediu e trocou o desenho duas vezes, ADR-0009 e ADR-0012). Watchdog de CPU e heap. | Já feito. É o diferencial de operação contra um processo Node que cresce até o OOM. |
| Não fazer o trabalho do React | Menos elemento, menos boundary no servidor, string direto em vez de `Uint8Array`. | A build `react-dom/server.bun` e o corte de preloads dinâmicos já estão no oxact (fases 8 e 9). React Compiler em Rust é a versão “no cliente” dessa ideia. | O compiler vale quando o gargalo medido for re-render no browser, não antes. |

Ordem que esses sistemas usam, quando o objetivo é TTFB e custo:

1. Não renderizar: HTML em cache, na borda, pré-aquecido.
2. Renderizar só o buraco: shell estático + fragmento dinâmico.
3. Não hidratar o que não interage.
4. Streaming com backpressure, compressão já feita, preload do que é crítico.
5. Só então: bundler mais rápido, compiler, bytecode, snapshot. O snapshot importa no boot e no incidente, não no request quente.

---

## O que isso sugere para o oxact

Não é uma das cinco perguntas, é a leitura cruzada. O que já está à frente não precisa ser refeito: SSR em streaming, snapshot, pré-compressão, binário único, portão de segurança na action, ISR com tag, fragmento cacheado com sessão, `hydrate = false`, pool de isolates.

O que os outros têm e pesa em desempenho ou em adoção, em ordem de retorno:

1. **Não adotar Flight às cegas.** RSC é o centro do Next e do Vinext, e é a família de CVE de 2025 e de 2026. Se entrar, o decoder fica atrás do mesmo tipo de portão que a action já tem, ou não entra.
2. **Shell estático + buraco dinâmico**, no espírito do PPR e do server island, em cima do `<Cached>` que já existe. Sem os cinco APIs de invalidação do Next.
3. **Prefetch que deduplica layout** e que não baixa a página inteira. Speculation rules como extra barato no HTML.
4. **Early Hints do CSS e da fonte** quando a resposta for streaming.
5. **Detecção automática de rota sem JS**, que o roadmap já lista. Astro e Fresh mostram que isso é feature de produto, não detalhe.
6. **Imagem: não embutir decodificador de SVG no processo.** Proxy ou `Cache-Control` em arquivo estático.
7. **Tipo da rota e da server function.** TanStack e o React Router 8 ganham DX aqui, e o oxact já tem o ponto de extensão (`Link`, loaders, actions com Zod).
8. **OpenTelemetry de render, action e banco**, já listado no roadmap. `after()` é a peça pequena que falta para não segurar a resposta.
9. **Pré-render por tráfego**, a ideia boa do Vinext, usando o log do próprio binário em vez da analytics de um vendor.
10. **i18n e metadata (sitemap, robots, OG)** são adoção, não req/s. Fazem falta no momento em que alguém migra um app Next de conteúdo. OG gerado em processo tem histórico de vazamento de memória; gerar no build ou num binário à parte.

O que não copiar: a matriz de cache do Next 16, o Edge runtime emulado, `inlineCss` global sem teto, e paridade de API com o Next. O Vinext está gastando o ano inteiro nisso e, no 1.0, ainda trata Cache Components como opcional. O oxact ganha sendo menor e mais explícito, desde que o benchmark público continue sendo a prova.

---

## Fontes

Next.js, posts oficiais:

- Next.js 16 (21 out 2025): https://nextjs.org/blog/next-16
- Next.js 16.1 (18 dez 2025): https://nextjs.org/blog/next-16-1
- Next.js 16.2 (18 mar 2026): https://nextjs.org/blog/next-16-2
- Next.js 16.3 (3 ago 2026): https://nextjs.org/blog/next-16-3
- Turbopack no 16.3 (29 jun 2026): https://nextjs.org/blog/next-16-3-turbopack
- Next.js 16.4 (6 out 2026): https://nextjs.org/blog/next-16-4
- Security release de julho de 2026: https://nextjs.org/blog/july-2026-security-release
- Release 16.4.6 (9 nov 2026): https://github.com/vercel/next.js/releases/latest

Next.js, docs (páginas com “last updated” entre set e nov 2026):

- Cache Components: https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheComponents
- Caching: https://nextjs.org/docs/app/getting-started/caching
- Migrando para Cache Components: https://nextjs.org/docs/app/guides/migrating-to-cache-components
- ISR com Cache Components: https://nextjs.org/docs/app/guides/incremental-static-regeneration-cache-components
- `after`: https://nextjs.org/docs/app/api-reference/functions/after
- OpenTelemetry: https://nextjs.org/docs/app/guides/open-telemetry
- Metadata (sitemap, robots, OG): https://nextjs.org/docs/app/api-reference/file-conventions/metadata
- `output`: https://nextjs.org/docs/app/api-reference/config/next-config-js/output
- Fontes: https://nextjs.org/docs/app/getting-started/fonts e https://nextjs.org/docs/app/api-reference/components/font
- `reactCompiler`: https://nextjs.org/docs/app/api-reference/config/next-config-js/reactCompiler
- `inlineCss`: https://nextjs.org/docs/app/api-reference/config/next-config-js/inlineCss
- `typedRoutes`: https://nextjs.org/docs/app/api-reference/config/next-config-js/typedRoutes

Vinext:

- Lançamento (24 fev 2026): https://blog.cloudflare.com/vinext/
- 1.0 (28 set 2026): https://blog.cloudflare.com/vinext-nextjs-on-vite/
- 1.4 (28 out 2026): https://vinext.dev/blog/vinext-1-4
- Dashboard de benchmark: https://benchmarks.vinext.workers.dev/
- Código do dashboard: https://github.com/cloudflare/vinext/tree/main/examples/benchmarks
- Repositório: https://github.com/cloudflare/vinext
- Issue do prerender e do TPR: https://github.com/cloudflare/vinext/issues/9
- Checagem independente de bundle (1 rota): https://github.com/h1n054ur/vinext-starter e https://vinext.h1n054ur.dev/
- Resumo de terceiros (2 nov 2026): https://blog.openreplay.com/vinext-nextjs-vite-alternative/
- InfoQ do lançamento (10 mar 2026): https://www.infoq.com/news/2026/03/cloudflare-vinext-experimental/

Hacker News e X:

- Thread principal (540 pontos): https://news.ycombinator.com/item?id=47142156
- Paridade não é meta: https://news.ycombinator.com/item?id=47149020
- Servidor Node de segunda classe: https://news.ycombinator.com/item?id=47144960
- Thread do 1.0: https://news.ycombinator.com/item?id=49882760
- Menção no X (19 nov 2026): https://x.com/R0u9h/status/2123257201129365532
- Typecheck do repo vinext via Vite+ (19 nov 2026): https://x.com/senthilk979/status/2123265005709619371
- Preço Vercel vs Vinext (17 nov 2026): https://x.com/surajairme/status/2122632068668813768

Segurança:

- VulnCheck, CVE-2025-55182 (3 dez 2025): https://www.vulncheck.com/blog/cve-2025-55182-react-nextjs
- JFrog, React2Shell: https://jfrog.com/blog/2025-55182-and-2025-66478-react2shell-all-you-need-to-know/
- Upwind, GHSA-xqc2-xf4c-x3h3 (8 nov 2026): https://www.upwind.io/blog/ghsa-xqc2-xf4c-x3h3-what-the-react-server-components-typed-array-rce-means-for-your-next-js-apps
- ThreatDefence, CVE-2026-126187 (atualizado 21 nov 2026): https://threatdefence.com/article/react-server-components-rce-ghsa-xqc2-xf4c-x3h3-patching-hunting
- Patch de novembro e vazamento de cache (7 nov 2026): https://www.reactlibraries.com/news/next-js-november-2026-security-release-cache-leaks-and-fixes
- Campanha que ainda explora React2Shell e CVE-2025-29927 (18 nov 2026): https://opensourcemalware.com/blog/react2steal-github-actions

Memória, build, self-host:

- RSC retido por request: https://github.com/vercel/next.js/issues/94919
- OOM em discussão: https://github.com/vercel/next.js/discussions/88603
- ISR em disco que é RAM: https://github.com/firebase/apphosting-adapters/issues/690
- OG + WASM: https://siddarthkay.com/blog/og-image-memory-leak-nextjs/
- `inlineCss` duplicado no output: https://github.com/vercel/next.js/issues/95141
- Deploy de 14,5 min: https://superblog.ai/blog/faster-nextjs-deploys/
- Chunks duplicados e a correção do próprio autor (16 nov 2026): https://x.com/l0gicgate/status/2122791554515648686

Outros frameworks:

- React Router v8 (17 jun 2026): https://remix.run/blog/react-router-v8
- Newsletter Remix, 3 estável e Router 8.5: https://remix.run/newsletter/47
- Newsletter de 17 nov 2026 (Remix 3.1/3.2, prefetch, CSP): https://remix.run/newsletter
- Remix 3 na prática (12 nov 2026): https://marmelab.com/blog/2026/11/12/remix-v3-fast-pages-thin-ecosystem.html
- TanStack Start, comparação (checada 11 set 2026): https://tanstack.com/start/latest/docs/framework/react/comparison
- Waku, comparação (revisada jul 2026): https://waku.gg/guides/comparison
- Qwik 2.0 RC, InfoQ (17 nov 2026): https://www.infoq.com/news/2026/11/quik-2-streaming/
- Leptos, islands: https://book.leptos.dev/islands.html
- Leptos server functions, versão 0.9.0-rc1 (31 out 2026): https://lib.rs/crates/leptos_server
- Dioxus vs Leptos (panorama de mai 2026, versão pode ter andado): https://rustify.rs/glossary/dioxus
- Hono, JSX no Deno: https://docs.deno.com/runtime/reference/jsx/
- Bun, bytecode ESM e 1.4 (guia de 20 nov 2026): https://esmodules.com/runtimes/
- Rsbuild SSR: https://rsbuild.rs/guide/advanced/ssr

Contexto interno, só para a leitura cruzada, não como fonte externa:

- `README.md` e `docs/ROADMAP.md` deste repositório, lidos em 21 nov 2026.
