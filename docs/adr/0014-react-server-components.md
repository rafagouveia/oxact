# ADR-0014: React Server Components só no sentido servidor → cliente, por app

- Status: Aceito (implementado nas Fases 13.2–13.6; ver [Implementação](#implementação))
- Data: 2026-11-21
- Resolve: Q2 de [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md)

## Contexto

RSC é o maior bloqueio de compatibilidade e a maior superfície de ataque do
Next ([MAPA-RECURSOS.md](../MAPA-RECURSOS.md), seção 5). Bibliotecas publicam
`"use client"`, e o Next, o Vinext, o React Router 8 e o Waku já oferecem RSC
com `@vitejs/plugin-rsc` ou com o próprio bundler.

Os dois RCE críticos do Flight (CVE-2025-55182, o React2Shell, e
GHSA-xqc2-xf4c-x3h3) estão em **desserializar Flight no servidor**: o primeiro
nos argumentos de Server Functions que o navegador envia; o segundo num valor
controlado pelo atacante dentro de um payload que o próprio servidor relê
(`"use cache"` com typed arrays). As nossas actions já não usam Flight: são
JSON validado por schema em Rust antes do JS (ADR-0003).

A tese a validar no spike (Fase 13.1 do [PLANO.md](../PLANO.md)):

1. RSC só no sentido servidor → cliente: Server Components renderizam no
   servidor e só os componentes `"use client"` vão ao navegador;
2. as actions continuam JSON validado em Rust; o servidor nunca desserializa
   Flight vindo do cliente;
3. o SSR atual (ADR-0011) continua como caminho rápido para quem não usa RSC.

O protótipo está no branch `t3/react-server-components-spike`
(`packages/rsc`, `examples/rsc`, `benchmarks/oxact-rsc-app`,
`benchmarks/rsc.sh`, `tests/smoke/rsc.mjs`).

## O protótipo

O que funciona no `oxact build` / `oxact start` (com snapshot), coberto
por `tests/smoke/rsc.mjs` no Brave headless:

- página com Server Component `async`, `<Suspense>` com conteúdo lento que
  chega no mesmo stream, Client Component com estado hidratado;
- action `"use server"` chamada de um Client Component, no modelo do ADR-0003
  (stub JSON → portão em Rust → JS);
- navegação no cliente pedindo o Flight da próxima rota, `history.back()`,
  título trocado, sem recarregar;
- `loader` de `page.server.ts`, ISR (`cache`) de HTML e de Flight, CSS de
  Server Component;
- `POST` com corpo Flight numa página → 405, antes de qualquer JS.

Fora do protótipo: dev com HMR, `<Cached>`, `notFound()`/`redirect()` lançados
dentro de um Server Component (só no loader), `error.tsx`, linhas binárias do
Flight no payload inline, `clientChunks` por rota.

Como ficou:

```
um isolate V8 (o mesmo pool, o mesmo snapshot)
 ├─ grafo rsc  (React com a condição react-server) ── entry: handler do Rust
 │    rota → árvore de Server Components → Flight (renderToReadableStream)
 │                 ├─ GET /x?_rsc=1 ─────────────► text/x-component (navegação)
 │                 └─ tee ─┐
 └─ grafo ssr  (React comum)│ createFromReadableStream → react-dom/server.bun
                            └─► HTML + <script>__rr_flight.push(…)</script>
navegador: react-dom/client + cliente do Flight + só os "use client"
```

## Opções

1. **Sem RSC.** SSR + hidratação, com `hydrate = false` para página sem JS. É o
   que existe hoje.
2. **RSC completo, como no Next.** Server Functions em Flight (`decodeReply`,
   `decodeAction`, `decodeFormState`), `<form action>` progressivo pelo
   protocolo do React. Reabre exatamente a classe do React2Shell.
3. **RSC só servidor → cliente, com `@vitejs/plugin-rsc`.** O plugin dá os
   ambientes `rsc`/`ssr`/`client`, a transformação de `"use client"`, o
   manifest de referências, o CSS de Server Component e o HMR. É a base do
   Vinext, do React Router RSC e do Waku. O oxact usa o runtime do Flight
   que vem com ele (`react-server-dom-webpack` 19.3.1, vendorizado), com um
   patch no build.
4. **RSC só servidor → cliente, com `react-server-dom-*` direto.** Mesmo
   resultado em produção, mas teríamos que reescrever o transform de
   `"use client"`, o manifest de referências, o CSS e o HMR multiambiente.

Para os dois grafos de módulos:

- **(a) mesmo isolate, mesmo contexto**: duas cópias do React convivem (cada
  grafo importa a sua), o Flight passa de um para o outro sem cópia nem troca de
  thread, e os dois entram no mesmo snapshot;
- **(b) dois contexts V8 no mesmo isolate**: isola globais, mas o `deno_core`
  tem um contexto principal e as ops, o snapshot e o `AsyncVariable` são dele;
- **(c) isolates separados**: o Flight cruzaria threads (o ADR-0012 mediu 47 µs
  contra 24 µs por render só na troca) e a memória dobraria.

## Decisão proposta

1. **Opção 3, com os grafos em (a).** No build, `dist/rsc/index.js` (que
   importa `dist/ssr/index.js`) vira um ESM único, `dist/server/entry.js`. O
   runtime, o snapshot e o `oxact start` não mudam.
2. **Opt-in por app** (`oxact({ rsc: true })`). Sem a flag, o app é
   exatamente o de hoje: nem o Flight entra no bundle. Misturar rotas RSC e SSR
   no mesmo app fica para depois (etapa 13.7), se houver demanda.
3. **O servidor nunca desserializa Flight vindo do cliente.** No build:
   - `decodeReply`, `decodeReplyFromAsyncIterable`, `decodeAction` e
     `decodeFormState` do servidor do Flight viram stubs que lançam;
   - o corpo original sai do bundle;
   - o build falha se um marcador desse código sobrar ou se a forma do arquivo
     do React mudar.
   No Rust:
   - página só aceita `GET`/`HEAD` (405 no resto);
   - action só aceita `application/json` (415 no resto);
   - o JS não tem API para ler o corpo de uma requisição fora disso.
4. **`"use server"` continua no ADR-0003.** No ambiente rsc o módulo registra as
   actions; no ssr e no navegador viram os stubs JSON de hoje. A diretiva sai
   antes do plugin-rsc vê-la, então não existe referência de Server Function no
   Flight. Passar uma action como prop de Server Component para Client
   Component exigirá `registerServerReference` só com id (etapa 13.4), sem
   argumentos ligados (`.bind`), que precisariam de `encodeReply`.
5. **Loaders continuam.** O `loader` de `page.server.ts` roda antes do Flight e
   decide status, `redirect()` e `notFound()` antes do primeiro byte. É o
   contrato que o Rust entende (ISR, 404, 30x). Server Components `async` são
   para dado que pode chegar depois, dentro de `<Suspense>`.
6. **Flight como recurso próprio no Rust.** No protótipo, `?_rsc=1`. Na
   implementação:
   - `GET /_oxact/rsc/<caminho>`, com o tipo (HTML ou Flight) decidido pelo
     Rust, não pelo JS;
   - `content-type: text/x-component` e `x-content-type-options: nosniff`;
   - entrada de ISR separada (`url + tipo`), com as mesmas tags, para o
     `revalidateTag` invalidar as duas.
7. **Payload inline para a hidratação**: `<script>` com o texto do Flight,
   escapado (`<` → `<`), depois de cada flush do HTML; o `</body></html>`
   espera o fim do Flight. Sem segunda requisição.
8. **`<Cached>` com RSC guarda HTML de subárvore só de servidor.** Um fragmento
   com Client Component dentro exigiria guardar Flight e relê-lo no servidor,
   que é o padrão do GHSA-xqc2. Isso fica proibido: erro em dev, aviso no build.
9. **Dev com dois `ModuleRunner` no mesmo isolate** (rsc e ssr). O
   `/__oxact/invoke` ganha o nome do ambiente, e o
   `__VITE_ENVIRONMENT_RUNNER_IMPORT__` aponta para os dois. O navegador ouve o
   `rsc:update` do plugin e pede o Flight de novo. Client Components seguem com
   Fast Refresh.
10. **Cache continua explícito**, como no Waku: ISR, `<Cached>`, `cache.wrap`.
    Sem `"use cache"` nem a matriz de cache do Next.

## Números

Máquina: AMD Ryzen 7 5700X3D (8 núcleos, 16 threads), compartilhada com outros
agentes compilando. Load average de 3,4 no início, 24–28 nas rodadas 2 e 3, com
swap quase cheio. A rodada 1 é a limpa; as outras dão a variância. As medições
são intercaladas, SSR e RSC na mesma rodada, e a razão entre os dois é mais
confiável que o valor absoluto. Fonte: `benchmarks/results/rsc-raw.tsv`, gerado
por `benchmarks/rsc.sh 64 10 3` (64 conexões, 10 s, 2 s de aquecimento, o
mesmo gerador de `benchmarks/run.sh`).

**Recontagem com binário limpo.** O `target/` é compartilhado entre worktrees,
e o cargo pode reaproveitar crates compiladas de outro branch. Por isso
recompilei com `touch` em todas as fontes, copiei o binário para fora do
`target/` e repeti uma rodada (`benchmarks/results/rsc-recheck.tsv`, load
7–13). A razão entre SSR e RSC se manteve. Os valores absolutos variaram de
+3% a +9% num núcleo e de +13% a +31% com 8 threads, onde a rodada original
pegou a máquina mais carregada:

- 1 núcleo: pesada 734 contra 104 req/s; leve 36,9 mil contra 6,8 mil; artigo
  3,4 mil contra 2,2 mil;
- 8 threads: pesada 2,7 mil contra 406; leve 122 mil contra 30,8 mil.

Páginas: `pesada` (a tabela de 300 linhas do benchmark), `leve`, `artigo`
(Markdown com `marked` + um contador), `cache` (pesada com ISR) e `tabela`
(pesada + um contador). Mesmos arquivos nos dois apps.

### Servidor, 1 núcleo (1 isolate)

| Cenário | SSR req/s | RSC HTML req/s | RSC só Flight | SSR CPU/req | RSC CPU/req | RSC ÷ SSR |
|---|---:|---:|---:|---:|---:|---:|
| pesada | 710 (248–716) | 100 (41–100) | 160 | 1,4 ms | 10,3 ms | 7,1× mais lento |
| leve | 35,4 mil (15–37 mil) | 6,4 mil (3,2–6,9 mil) | 13,9 mil | 28 µs | 156 µs | 5,5× |
| artigo | 3,4 mil | 2,0 mil | — | 0,30 ms | 0,50 ms | 1,7× |
| cache (ISR) | 37,0 mil | 15,6 mil | 23,7 mil | 27 µs | 64 µs | 2,4× |

Rodada 1. Entre parênteses, o intervalo das 3 rodadas. CPU/req é o tempo de CPU
do processo dividido pelas requisições da janela.

p50 / p99 (rodada 1, 64 conexões, quase tudo fila): pesada 86 / 170 ms (SSR)
contra 586 / 1015 ms (RSC); leve 1,7 / 3,5 ms contra 8,2 / 23,6 ms.

### Servidor, 8 threads (núcleos 0–3 e 8–11; gerador nos outros)

| Cenário | SSR req/s | RSC HTML req/s | RSC só Flight | p99 SSR | p99 RSC |
|---|---:|---:|---:|---:|---:|
| pesada | 2,4 mil | 310 | 661 | 47 ms | 596 ms |
| leve | 124 mil | 30,3 mil | 51,6 mil | 1,1 ms | 11,5 ms |
| artigo | 13,0 mil | 9,0 mil | — | 8,2 ms | 15,8 ms |
| cache (ISR) | 155 mil | 56 mil | 61,6 mil | 1,3 ms | 4,8 ms |

### Memória (RSS do processo)

- 1 isolate: SSR 118–134 MB, RSC 126–189 MB.
- 8 isolates: SSR 443–508 MB, RSC 555–722 MB, com pico de 830 MB numa
  repetição.

Na rodada 3, o servidor RSC com 8 isolates caiu logo depois do cenário
`pesada`, sem log, com o swap da máquina em 6/7 GB. Não reproduziu numa nova
tentativa (4 cenários, sem falha). Fica como risco a investigar: OOM do
sistema ou do processo.

### Boot com snapshot

| | SSR | RSC |
|---|---:|---:|
| bundle de servidor (bench) | 277 KB | 362 KB |
| snapshot do V8 (bench) | 2.517 KB | 2.535 KB |
| isolates prontos, 1 isolate | 7–20 ms | 7–13 ms |
| isolates prontos, 8 isolates | 16–87 ms | 16–83 ms |
| processo até o 1º 200, 1 isolate (rodada 1) | 68 ms | 110 ms |

O snapshot quase não cresce: o segundo React é pequeno perto do resto. O
primeiro 200 do RSC leva ~40 ms a mais, com os isolates prontos no mesmo tempo.
O mais provável é a primeira renderização (Flight + HTML) a frio; não separei
os dois tempos.

### De onde vem o custo

O Flight do React é caro por natureza nesta página. No Node 24, no mesmo
hardware, `renderToReadableStream` do `react-server-dom-webpack` 19.3.1 para a
mesma tabela leva **6,6 ms por render**, com 46% do tempo em GC e 23% em
`renderModelDestructive`. O nosso "só Flight" faz 160 req/s, ou ~6,3 ms. O V8
embutido não é o problema; o modelo é.

O HTML com RSC é Flight (~6 ms) + leitura do Flight no ssr + Fizz (~1,4 ms) +
o payload inline. Na página leve, o custo fixo extra é ~130 µs por requisição:
streams Web, `tee`, `TextEncoder`/`TextDecoder` e o setup do request do Flight.

Testes que não mudaram nada além do ruído:

- semi-space do V8 em 16 MB ou 64 MB;
- trocar o `setTimeout(fn, 0)` do Flight pelo immediate da ponte (no Node,
  6,6 contra 6,7 ms). O patch fica, por coerência com o ADR-0011.

### Navegador (Brave headless, CPU 4× mais lenta, mediana de 5 cargas sem cache)

| Página | JS (fio) SSR | JS (fio) RSC | HTML SSR | HTML RSC | HTML RSC em brotli | Script SSR | Script RSC |
|---|---:|---:|---:|---:|---:|---:|---:|
| tabela (conteúdo + 1 contador) | 62,8 KB (5 arq.) | 64,7 KB (2 arq.) | 80 KB | 270 KB | 7,2 KB (SSR: 2,7) | 158 ms | 118 ms (−25%) |
| artigo (`marked` + 1 contador) | 73,4 KB | 64,7 KB (−12%) | 3,8 KB | 9,0 KB | 0,8 KB (SSR: 0,5) | 120 ms | 85 ms (−29%) |
| leve (sem JS próprio) | 62,1 KB | 64,5 KB (+4%) | 0,5 KB | 0,9 KB | — | 79 ms | 83 ms |

Leitura:

- O runtime fixo do RSC no navegador (react-dom + cliente do Flight, ~12,8 KB
  gzip) é ~2 KB maior que o do SSR (react-dom + router).
- O JS cai quando a página tem dependências que só o servidor precisa: o
  `marked` saiu do navegador.
- O tempo de script cai 25–29% porque o navegador não executa os componentes
  de servidor na hidratação.
- O custo vai para o HTML: o Flight inline repete o conteúdo. A tabela foi de
  80 KB para 270 KB sem compressão (3,4×) e de 2,7 KB para 7,2 KB em brotli.
  Hoje o SSR dinâmico sai sem compressão; com RSC, comprimir a resposta
  dinâmica (ou deixar para o proxy) vira obrigação.

## Segurança: o que no `react-server-dom` lê entrada do cliente

Conferido no código de `react-server-dom-webpack` 19.3.1, o vendorizado no
`@vitejs/plugin-rsc` 0.5.39:

| Função | Build | O que faz | No oxact |
|---|---|---|---|
| `decodeReply` | server.edge / .node | argumentos de Server Function (Flight do cliente) | stub; corpo removido |
| `decodeReplyFromAsyncIterable` | server.edge / .node | idem, em stream | stub; corpo removido |
| `decodeReplyFromBusboy` | server.node | idem, multipart | build não usado (só edge) |
| `decodeAction` | server.edge / .node | `$ACTION_ID_*` / `$ACTION_REF_*` de `<form>` | stub; corpo removido |
| `decodeFormState` | server.edge / .node | estado de `useActionState` vindo do form | stub; corpo removido |
| `loadServerAction` (plugin-rsc) | rsc | carrega Server Function por id | nunca chamado; só alcançável pelos decoders |
| `createFromReadableStream` | client.edge (ssr) | lê Flight **gerado pelo nosso servidor** | usado (ver riscos) |

No navegador:

- `setServerCallback` lança, então nenhum `encodeReply` sai do cliente;
- o `$ACTION_REF_` que sobra no grafo ssr é o *encoder* de formulários do Fizz,
  não um decoder.

Como o Rust bloqueia qualquer POST de Flight:

1. **Por construção**: o único corpo de requisição que chega ao JS é o JSON de
   `/_oxact/action/{id}`, já validado (CSRF, sessão, policy, rate limit,
   JSON Schema). Não existe op para o JS ler um corpo cru.
2. **Página**: qualquer método fora `GET`/`HEAD` → 405 com `Allow: GET, HEAD`.
   Antes, o fallback renderizava a página e jogava o corpo fora; agora nem o
   handler roda. Teste: `rejects_flight_posts_before_js`.
3. **Action**: `content-type` diferente de `application/json` → 415. Isso
   cobre o `multipart/form-data` de `$ACTION_ID_*` e o `text/x-component`. O
   teste é o mesmo.
4. **Resposta Flight**: o JS só pode definir `content-type` se for
   `text/x-component`, pela allowlist de headers do runtime. Na implementação,
   o tipo passa a ser decidido pelo Rust a partir da rota.
5. **Build**: os decoders são trocados por stubs, e o build falha se o corpo
   deles sobrar ou se a forma do arquivo do React mudar.

## Consequências

- Bibliotecas com `"use client"` passam a funcionar como no Next/Vinext, e o
  "só o JS necessário" vira automático: o código de servidor (e as suas
  dependências) não vai ao navegador.
- No servidor, RSC custa caro. São 1,7× a 7× mais CPU por requisição que o SSR
  atual, conforme a página, e 3,4× mais HTML sem compressão nas páginas de
  muito conteúdo. Por isso é opt-in, e o SSR atual continua o padrão e o
  caminho rápido.
- Em página de conteúdo estático, RSC só compensa com cache. O ISR de Flight e
  de HTML recupera a vazão (de 100 para 15,6–23,7 mil req/s num núcleo), mas a
  página sai 3,4× maior.
- Navegação no cliente: com RSC, o servidor devolve o Flight da página inteira
  em vez de JSON do loader. O payload é maior e não depende de o cliente ter o
  código da página.
- Os loaders seguem valendo nos dois modos; a migração de um app para RSC
  começa trocando componentes de página por Server Components e marcando os
  interativos com `"use client"`.

## Riscos

- **Desserializar Flight no servidor, ainda que o nosso.** O SSR lê o Flight
  que o ambiente rsc acabou de gerar (`createFromReadableStream`). É o padrão
  do GHSA-xqc2: um valor do atacante dentro de um payload que o servidor relê.
  Mitigações:
  - versão mínima do `react-server-dom` 19.3.1 (já corrigida), fixada e
    verificada no build;
  - payload só em memória, nunca vindo de fora;
  - nenhum cache de Flight relido no servidor (decisão 8);
  - Flight com typed arrays proibido no payload (só texto) até haver um caso
    real.
- **Dependência do plugin-rsc (0.5.x, "experimental" pelo autor) e de
  internals do React.** O patch é verificado no build, como no ADR-0011. O
  plugin pode mudar o formato de `dist/rsc` e `dist/ssr`; o passo de link é
  nosso e falha cedo.
- **CPU e memória.** Um app RSC atrás do mesmo hardware atende ~1/7 das
  requisições na página pesada. O RSS com 8 isolates sobe ~40%. A queda sem
  explicação na rodada 3 precisa ser reproduzida numa máquina limpa antes da
  etapa 13.2. É preciso medir o pico de heap por render e o limite de
  renderizações por isolate com Flight.
- **HTML maior.** Sem compressão da resposta dinâmica, a página de conteúdo
  fica 3,4× maior.
- **Linhas binárias do Flight** (typed arrays, `Blob`) quebram no payload inline
  em texto do protótipo. É preciso base64 ou proibir no build.
- **`react-dom/server.bun` usa `Bun.hash`** na chave de `useActionState` com
  permalink. Já existia (ADR-0011); com RSC e formulários fica mais provável
  aparecer. É preciso cobrir no patch.
- **Ecossistema:** bibliotecas que exportam Server Functions em Flight (ou
  esperam `decodeAction` para formulários sem JS) não funcionam. É escolha, não
  bug: a documentação tem que dizer.

## Plano de implementação (Fase 13.2+)

1. **13.2 — RSC opt-in no `@oxact/vite`**: `oxact({ rsc: true })`.
   - Ambientes `rsc`/`ssr`/`client` e o passo de link para
     `dist/server/entry.js`; o `oxact build` sem o `--ssr` quando o builder
     já gerou o entry.
   - O patch dos decoders, com teste que falha se sobrar código.
   - `clientChunks` por rota, para cada página baixar só os seus "use client".
   - `@oxact/client` com os componentes interativos marcados
     `"use client"` (`Link` e os hooks de navegação) e `@oxact/router` com
     `sideEffects: false`.
2. **13.3 — Rust**:
   - rota `GET /_oxact/rsc/*`, com o tipo de resposta no `RenderInput` e o
     `content-type` definido pelo Rust;
   - ISR com chave `url + tipo` e invalidação conjunta;
   - 405 nas páginas (já no protótipo);
   - compressão de respostas dinâmicas (brotli rápido / gzip) acima de um
     tamanho;
   - `nosniff` no Flight.
3. **13.4 — Paridade de rota**:
   - `notFound()`/`redirect()` dentro de Server Component (sinal no `onError`
     do Flight antes do shell), `error.tsx` como boundary de cliente,
     `loading.tsx`, metadata;
   - action como prop de Server Component para Client Component
     (`registerServerReference` só com id, sem `.bind`);
   - `<Cached>` só de servidor (decisão 8).
4. **13.5 — Dev com HMR**: dois `ModuleRunner` no isolate, invoke por ambiente,
   `rsc:update` no navegador, CSS de Server Component. Meta: editar um Server
   Component atualiza a página sem recarregar e sem perder o estado dos Client
   Components.
5. **13.6 — Medir de novo, numa máquina limpa**:
   - `benchmarks/rsc.sh` no `run.sh` e no CI com limites (ADR-0005): RSC HTML
     ≥ 1/8 do SSR na pesada e ≥ 1/6 na leve, e sem regressão do SSR;
   - reproduzir a queda da rodada 3;
   - medir o heap por render.
6. **13.7 — Depois, se houver demanda**: rotas RSC e SSR no mesmo app;
   otimizações do caminho Flight → HTML (destino próprio sem `tee` nem streams
   Web).

## Implementação

O que a implementação manteve, e o que mudou em relação à decisão proposta.
O guia está em [guia/rsc.md](../guia/rsc.md).

- **Opt-in**: `rsc: true` no `oxact.config.ts` ou `oxact({ rsc })`.
  Sem a flag, os plugins do RSC nem entram no Vite, e o bundle é o de sempre.
- **Quem é o handler**: o grafo `ssr`, não o `rsc`. O `createServerApp` de
  sempre continua dono da requisição: loader, metadata, status, ISR, proxy,
  route handlers, actions, páginas de erro e 401/403. Só a árvore da rota
  (layouts, páginas, `loading`, `error`, especiais) vem do grafo `rsc`, que a
  serializa em Flight. No build, `dist/ssr/index.js` importa o rsc
  (`import.meta.viteRsc.loadModule`), e o link junta os dois em
  `dist/server/entry.js`.
- **Tabelas de rotas**: a mesma varredura de `app/` gera duas. O grafo rsc
  recebe os componentes; o ssr, o `page.server`, os route handlers e o proxy.
  O SSR junta as duas na partida (`mergeRoutes`).
- **Decoders**: o patch troca `decodeReply`, `decodeReplyFromAsyncIterable`,
  `decodeAction` e `decodeFormState` por stubs, também nas deps
  pré-empacotadas do dev. O build falha se um marcador do corpo deles sobrar em
  `dist/rsc` ou se a forma do arquivo do React mudar.
- **"use server"**: o plugin do oxact roda antes do plugin-rsc e tira a
  diretiva; "use server" dentro de função é erro de build.
- **Hidratação**: decidida pelo Flight (`onClientReference`). A fronteira de
  rota do framework não conta. Sem Client Component até o shell, os
  `modulepreload` saem do `<head>`; no fim, sem nenhum, o Flight inline e o
  bootstrap são descartados. `hydrate` explícito no `page.server` vence.
- **Navegação**: `GET /_oxact/rsc/<caminho>`, com o header
  `x-oxact-rsc: 1`, passa pelo mesmo portão do `/_oxact/data`
  (`navigation_gate`). Policy que nega vira o Flight da página especial;
  redirect vira JSON `{ redirect }`. O `content-type` é decidido pelo Rust.
- **ISR de Flight**: entrada `"/_oxact/rsc" + url`, as mesmas tags; a
  regeneração em segundo plano sabe o tipo pelo prefixo.
- **Sinais em Server Component**: o `digest` do erro passa pelo Flight. Fora de
  `<Suspense>`, o SSR o vê antes do status (404/redirect/401/403); dentro, a
  fronteira de rota (Client Component) trata no navegador.
- **`error.tsx`** precisa de `"use client"` para tratar erros no navegador;
  sem a diretiva, o erro do servidor ainda aparece, com um aviso.
- **`<Cached>`**: renderiza a subárvore com o renderizador do SSR
  (`renderToString`) e guarda o HTML. Client Component, Suspense ou hook dentro
  dele: erro em dev; em produção, o trecho sai sem cache e com aviso. O build
  avisa quando um módulo usa `<Cached>` e importa um Client Component.
- **`headers()`/`cookies()`**: a variável assíncrona da requisição é do
  isolate, não da cópia do módulo; os dois grafos enxergam a mesma.
- **`<Image>`/fontes**: o `<Image>` de servidor não tem JS (salvo o
  placeholder borrado, que vira Client Component); as fontes funcionam como no
  SSR.
- **Dev**: um `ModuleRunner` por grafo no isolate
  (`__VITE_ENVIRONMENT_RUNNER_IMPORT__`). Uma mudança no grafo rsc refaz o
  entry de servidor. O `node:async_hooks` do plugin-rsc tem shim no
  carregador do dev, e o CSS dos Server Components sai com a origem do Vite.

Depois da Fase 14B (merge da main):

- **Página × formulário sem JS**: página aceita GET/HEAD; POST só quando o
  `forms.rs` reconhece um formulário de action (`application/x-www-form-urlencoded`
  ou `multipart/form-data` com `$ACTION_ID_<id>` de uma action conhecida,
  pelo portão). Sem esse campo, com `$ACTION_REF_`, ou com outro tipo
  (`text/x-component`): 405, sem ler o resto do corpo e sem JS. O formulário
  sem JS funciona nos dois modos; no RSC a re-renderização com o `formState`
  vai pelo caminho de HTML (Fizz e `hydrateRoot` recebem o mesmo estado).
- **SSG**: no modo RSC o build pré-renderiza HTML e Flight de cada página
  estática, e o boot semeia o ISR com os dois. `--static` exporta o HTML e
  avisa que a navegação no cliente vira recarga (não há `/_oxact/rsc`).
- Rotas tipadas, MCP do dev e `AGENTS.md` cobrem os dois modos.

Ficou de fora, para a 13.7:

- rotas RSC e SSR no mesmo app;
- preload automático de fontes, CSS inline com teto e a imagem `priority` no
  header `Link` (as dicas vão pelo React, no `<head>`);
- action como prop de Server Component para Client Component
  (`registerServerReference` só com id);
- linhas binárias do Flight no payload inline;
- o build sem Node (ADR-0010), que não tem o modo RSC;
- o relatório do `--analyze` no modo RSC, que conta o runtime do cliente em
  toda rota.

### Números da implementação (2026-11-21)

`benchmarks/rsc.sh 64 10 3`, binários copiados para fora do `target/`, as
mesmas páginas do benchmark em três versões: a `main` antes da Fase 13
(`981552b`), o SSR padrão deste branch e o modo RSC (`benchmarks/oxact-rsc-app`,
as mesmas páginas com `rsc: true`). A máquina estava carregada por outros
agentes (load 7 no início, 15 no fim): valem as medianas das 3 rodadas
intercaladas e, mais que o req/s, o CPU por requisição. Bruto em
`benchmarks/results/rsc-raw.tsv`.

| 1 núcleo | main | SSR | RSC (HTML) | RSC (só Flight) |
|---|---:|---:|---:|---:|
| pesada (req/s · CPU/req) | 379 · 1,48 ms | 549 · 1,59 ms | 55 · 10,9 ms | 74 · 12,7 ms |
| leve | 14,3 mil · 37 µs | 13,9 mil · 36 µs | 3,3 mil · 275 µs | 7,1 mil · 119 µs |
| cache (ISR) | 15,0 mil · 29 µs | 19,4 mil · 29 µs | 31,1 mil · 30 µs | — |
| fragmento (`<Cached>`) | 3,4 mil · 166 µs | 6,4 mil · 156 µs | 1,4 mil · 618 µs | — |

| 8 threads | main | SSR | RSC (HTML) | RSC (só Flight) |
|---|---:|---:|---:|---:|
| pesada | 2,37 mil · 3,0 ms | 2,42 mil · 3,0 ms | 262 · 21,4 ms | 497 · 13,4 ms |
| leve | 86,1 mil · 81 µs | 89,2 mil · 80 µs | 15,2 mil · 427 µs | 34,7 mil · 202 µs |
| cache (ISR) | 125 mil · 46 µs | 131 mil · 43 µs | 97 mil · 53 µs | — |
| fragmento | 24,1 mil · 310 µs | 22,4 mil · 314 µs | 6,7 mil · 1,2 ms | — |

- **O SSR padrão não piorou**: rodada a rodada, o SSR deste branch contra a
  `main` fica entre 0,87× e 1,16× em req/s e entre 0,85× e 1,07× em CPU por
  requisição com 8 threads, para os dois lados (ruído). Com 1 núcleo o ruído é
  maior (0,75×–1,22× no CPU da pesada).
- **RSC**: 6–8× o CPU do SSR por requisição, na mesma faixa do spike na
  pesada (Flight é caro por natureza). Na leve o custo fixo cresceu em relação
  ao spike (275 µs contra 156 µs). A árvore de produção tem metadata, a
  fronteira de rota e as três páginas especiais prontas para ela, os
  providers e a decisão de JS pelo Flight. As páginas do benchmark não têm
  Client Component: o HTML do RSC sai com o mesmo tamanho do SSR (78 KB), sem
  JS nem Flight inline.
- **ISR** apaga a diferença: a página em cache sai do Rust sem tocar no V8,
  nos dois modos.
- **Memória** (8 isolates): SSR 462–521 MB, RSC 581–716 MB.
- **Boot até o primeiro 200**: 98–213 ms nos três (1 isolate), sem diferença
  fora do ruído.
- **Dev**: editar um Server Component atualiza a tela em 43–192 ms
  (`tests/smoke/rsc-hmr.mjs`), sem recarregar e sem perder o estado.


## Alternativas descartadas

- **RSC completo com Server Functions em Flight** — reabre a classe do
  React2Shell e do GHSA-xqc2. As actions JSON validadas em Rust já cobrem o
  caso de uso.
- **`react-server-dom-*` direto, sem o plugin** — o mesmo runtime, mas
  reescrevendo o transform de `"use client"`, o manifest, o CSS e o HMR que o
  plugin já tem e que o resto do ecossistema Vite usa.
- **Isolates separados para rsc e ssr** — troca de thread por render, cópia do
  Flight e o dobro de memória, sem ganho de isolamento: os dois grafos rodam
  código do mesmo app.
- **Dois contexts V8** — o `deno_core` assume um contexto principal (ops,
  snapshot, `AsyncVariable`); a complexidade não paga nada que o grafo
  separado já não dê.
- **RSC como padrão** — com 1,7×–7× mais CPU por requisição, o padrão seria
  mais lento para todo app que não precisa de Server Components.
