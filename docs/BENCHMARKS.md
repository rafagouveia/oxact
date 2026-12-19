# Benchmarks

Reproduzível com `benchmarks/run.sh`. Saída em `benchmarks/results/`: `latest.md`
(tabelas), `latest.json` (dados) e `latest.html` (gráfico).

## Tabela interativa de 300 linhas

Duas rodadas locais em produção usaram uma tabela com filtro e ordenação,
distinta do contador de /interativa e da tabela de leitura do ensaio histórico.
Os tamanhos representam scripts externos em visitas frias com gzip 6 por arquivo.
Não compare diretamente com a coluna Brotli do contador.

| Modo | Antes | Primeira rodada | Segunda rodada |
|---|---:|---:|---:|
| SSR | 77.791 B | 76.814 B | 76.104 B |
| RSC | 77.560 B | 77.345 B | 77.368 B |

A leitura manteve zero JS executável nas duas modalidades. No RSC a segunda
rodada adicionou 23 B gzip para limitar prefetch e invalidá-lo após ações.
O manifesto agora contabiliza também o grupo de cliente de 2.735 B brutos
que já era transferido. Não houve economia desse arquivo na rede.

Na segunda rodada com 32 conexões, um núcleo e três execuções, o SSR marcou
705 req/s, p99 de 77,95 ms e RSS mediano de 122 MiB sob carga. O Rex marcou
584 req/s, 64,19 ms e 124 MiB. A carga fechada oferece taxas diferentes a
cada alvo. No controle intercalado do próprio SSR a vazão passou de 708 para
702 req/s e o RSS de 117,86 para 123,21 MiB. Não houve melhora consistente
do servidor. Reservar a vaga antes de contabilizar o trabalho corrige o
cancelamento enquanto se espera no canal. O caminho de worker único dispensa
ordenar workers e o corpo de bloco único evita um vetor. Isso não garante
queda de memória do processo. As páginas públicas pré-renderizadas em cache
alcançaram 26.936 req/s em SSR e 26.207 no RSC. Esses acertos não renderizam
a tabela a cada requisição.

## Terceira rodada com taxa fixa e rampa

Use o [ensaio de capacidade](../benchmarks/capacity/README.md). A tabela SSR
interativa renderiza os mesmos dados de módulo em cada resposta. O ensaio
compara HTML dinâmico sem cache de página. A validação em Chromium conferiu
captura integral, 1.500 células, filtro, ordenação e restauração sem recarregar.
Cada alvo rodou sozinho em uma CPU lógica, com três reinícios em produção.
A ordem foi Oxact SSR, Rex Pages 0.20.2, RustJX 0.3.1 e Next.RS 0.3.0.

| Alvo | p50 / p95 / p99 a 10 req/s (ms) | req/s com 4 simultâneas (mín–máx) | p99 com 4 (ms) | RSS inicial / com 4 (MiB) | CPU com 4 (ms/req) | JS externo gzip 6 (B) |
|---|---|---|---:|---|---:|---:|
| Oxact | 2,68 / 3,98 / 4,67 | 504 (441–772) | 11,09 | 85 / 117 | 1,98 | 76.104 |
| Rex | 2,94 / 5,88 / 8,31 | 637 (547–646) | 10,00 | 53 / 122 | 1,57 | 71.876 |
| RustJX | 11,60 / 19,06 / 29,44 | 98 (97–100) | 61,23 | 34 / 78 | 10,13 | 75.234 |
| Next.RS | 50,29 / 91,65 / 110,17 | 19,8 (19,3–20,1) | 234,51 | 35 / 33 | 49,84 | 72.812 |

São medianas por execução. A taxa fixa inclui atraso do gerador e o p99
de 60 pedidos é o máximo. O Rex enviou cabeçalhos antes e transferiu 3.268 B
do roteador na recarga. O Oxact transferiu zero JS na recarga. Os quatro
precisaram de JS na primeira visita e de zero JS adicional nas ações locais.
Conservar à força os caminhos de slots e i18n sem usá-los adicionou 1.709 B
gzip ao cliente SSR. Essa economia já estava na segunda rodada.

Na rampa independente, os últimos degraus aprovados nas três execuções foram
352, 292, 81 e 17 req/s, respectivamente. Oxact e Rex esbarraram no limite
de 32 em voo com perda de envios a 529 e 438 req/s. RustJX a 90–103 e Next.RS
a 19–22 concluíram menos de 95% dentro da janela. Todas as 12 instâncias
voltaram a 10 req/s com conteúdo íntegro, sem erro HTTP, timeout ou queda.
Os degraus de três segundos partem de referências diferentes. Não definem
capacidade contínua ou uma classificação universal. A dispersão em C4 e a
mudança de ordem frente a C32 desaconselham atribuir ganho a uma mudança de
runtime. Não houve mudança de runtime nesta rodada.

## Quarta rodada com alternância e controle do gerador

O [runner de capacidade](../benchmarks/capacity/README.md) agora limita a
96 em voo e distingue perdas de agenda, saturação do cliente e drenagem.
Com um controle local de 81.011 B e 55 ms de espera, o cliente emitiu os
6.300 pedidos agendados a 300, 800 e 1.000 req/s em etapas de 3 s. Chegou a
67 em voo, sem descartes. Isso calibra o cliente, não a aplicação.

No primeiro bloco, três pares alternados do SSR original e do Rex, em C4
por 6 s após aquecimento, deram 715 (676–726) e 606 (594–618) req/s. A
vantagem anterior do Rex em C4 não se repetiu. A 400 req/s o p99 foi
31,66 ms no Oxact e 7,70 no Rex. A CPU lógica 10, irmã da CPU 2 que
executava os servidores, esteve ocupada 99,8% e 13,6% em mediana nesse
degrau. Fixar a afinidade não reserva o núcleo físico.

No segundo bloco, cada trio usou o SSR otimizado, o original e o Rex.
As medianas C4 foram 689, 543 e 532 req/s, com p99 de 9,50, 11,12 e
10,96 ms. O RSS mediano ficou entre 121 e 122 MiB. No mesmo processo
otimizado houve 442 conclusões em um segundo com a CPU irmã a 99% e 778
com a irmã a 2%. Os segundos vizinhos não são amostras independentes.
O p99 mediano a 400 req/s subiu de 9,03 para 18,32 ms entre as versões
nesse bloco. Houve perdas de agenda e interferência variável. Não atribua
as diferenças de vazão ou latência à otimização.

Em três pares extras a 400 req/s sem rampa anterior, o modo `fixed`
completou 14.400 respostas sem erro ou perda. O p99 mediano foi 5,08 ms
no original (4,44–5,82) e 5,84 no otimizado (4,23–7,28). A ocupação da
CPU irmã também mudou. Uma regressão de latência não está descartada.
Antes de promover a mudança, repita com o núcleo físico reservado.

A ponte de HTML reaproveita a String do V8 se ela já tem o tamanho exato
e mantém a cópia para texto emprestado ou capacidade excedente. O vetor de
argumentos começa com quatro posições. A medição separada confirmou 4.191
respostas de 81.011 B com essa forma em C4. O ganho verificado é evitar uma
cópia do corpo e o crescimento do vetor nesse caminho. O JS externo SSR
permaneceu em 76.104 B gzip. Não se alteraram a hidratação, as políticas
de acesso, o cache ou os limites de produção.

## Método

- Mesmas páginas em todos os alvos (`benchmarks/shared/`, copiadas por
  `benchmarks/shared/preparar.mjs`), build de produção:
  - **pesada**: tabela de 300 linhas, SSR a cada requisição (`force-dynamic` no
    Next e no Vinext);
  - **leve**: página quase vazia, mede o custo fixo do framework;
  - **cache**: a página pesada servida do ISR (oxact, Next e Vinext);
  - **fragmento**: a página pesada com a tabela em `<Cached>` (só oxact);
  - **flight-pesada / flight-leve**: o payload RSC que a navegação no cliente pede
    (`?_rsc` com `RSC: 1` no Next e no Vinext, `/_oxact/rsc` no oxact);
  - **/interativa** (um contador `"use client"` e 2,1 KB de CSS) e **/imagem** (uma
    capa de 2400×1600, PNG de 7,1 MB), só para medir bytes (`benchmarks/bytes.mjs`).
- Alvos: oxact nos dois modos — **SSR** padrão (hidratação, sem Flight) e
  **`rsc: true`** (Server Components, o comparável ao App Router) —, Next.js 16.4.6
  (`next start`), **Vinext 1.4.6** (`vinext start`; a reimplementação da API do
  Next sobre o Vite 8, da Cloudflare, rodando em Node), React Router 8
  (`react-router-serve`) e, como referência, Node e Bun puros (só
  `react-dom/server`, sem roteador nem hidratação).
- **1 núcleo**: cada servidor preso a uma CPU com `taskset`, com todas as suas
  threads (HTTP, GC, libuv); o gerador de carga fica fora daquele núcleo físico.
- **Vários núcleos**: cluster do Node (como o pm2) no Next, Vinext, React Router e
  Node, `reusePort` no Bun, um isolate por thread no oxact. Servidor e gerador
  dividem as 16 threads: compare as razões, não os absolutos.
- Gerador próprio (`benchmarks/loadgen`): 64 conexões keep-alive, 5 s + 3 s de
  aquecimento, latência até o fim do corpo. Também mede subida e memória (RSS da
  árvore de processos depois da página pesada).
- `BENCH_ROUNDS=3` mede todos os alvos em 3 rodadas intercaladas e o relatório usa
  a mediana de cada um. `BENCH_ONLY` limita os alvos; `BENCH_EXTRAS=1` roda também
  `bytes.mjs`, `ppr.mjs` e `ws.mjs` e junta tudo no `latest.json`.
- O esquema do `latest.json` (chaves antigas e novas: `metrics`, `bytes`, `ppr`,
  `websocket`, `ratios`, as linhas `rsc-*`) está no topo de `benchmarks/report.mjs`.

## Resultados (2026-11-22, Ryzen 7 5700X3D)

`BENCH_ROUNDS=3 BENCH_COMPRESSION=1 benchmarks/run.sh 64 5`, mediana de 3 rodadas
([latest.md](../benchmarks/results/latest.md)). A medição só começou com a carga
média de 1 min abaixo de 2 (1,85 no início; outros agentes usam a máquina) e com
o lock de benchmark. Linhas de 1 núcleo: servidor na CPU 0, gerador nas outras 14
threads. Requisições por segundo:

| Cenário | oxact (SSR) | oxact (`rsc: true`) | Next.js 16 | Vinext 1.4 | React Router 8 | Node puro | Bun puro |
|---|---:|---:|---:|---:|---:|---:|---:|
| Pesada, 1 núcleo | **731** | 109 | 67 | 68 | 354 | 353 | 148 |
| Pesada, 16 threads | **3.736** | 667 | 392 | 497 | 2.063 | 2.477 | 1.188 |
| Leve, 1 núcleo | 26.138 | 4.205 | 704 | 645 | 1.855 | 12.686 | **28.504** |
| Leve, 16 threads | 112.857 | 29.754 | 5.051 | 5.092 | 13.549 | 93.221 | **148.347** |
| Cache (ISR), 1 núcleo | 32.888 | **34.115** | 755 | 1.173 | — | — | — |
| Cache (ISR), 16 threads | 139.169 | **139.558** | 6.495 | 6.602 | — | — | — |
| Fragmento (`<Cached>`), 1 núcleo / 16 | 6.428 / 28.565 | — | — | — | — | — | — |
| Flight da pesada, 1 núcleo / 16 | — | **176 / 1.124** | 120 / 740 | 125 / 1.039 | — | — | — |
| Flight da leve, 1 núcleo / 16 | — | **9.348 / 55.903** | 1.185 / 9.398 | 1.000 / 8.253 | — | — | — |

Latência p99 da página pesada com 16 threads: oxact 41 ms, `rsc: true` 213 ms,
Vinext 285 ms, Next 363 ms, React Router 73 ms. Com 1 núcleo o p99 do Next e do
Vinext passa de 5 s (fila), o do oxact fica em 159 ms.

Memória após a carga com 16 threads: oxact 0,92 GB, `rsc: true` 1,54, Bun 1,26,
Node 2,66, React Router 4,0, Vinext 5,6, Next 6,0. Com 1 núcleo: oxact 149 MB,
`rsc: true` 176, Bun 144, Node 226, React Router 296, Next 452, Vinext 493.
Subida até a 1ª resposta (o binário, sem build): oxact 73–88 ms, `rsc: true`
99–106 ms, Vinext 440–712 ms, Next 476–708 ms.

## Leitura

- **SSR padrão, página pesada**: ~11× o Next e o Vinext num núcleo (7,5–9,5× com 16
  threads), ~2× o React Router e o Node puro, ~5× o Bun puro.
- **Página leve**: 37–40× o Next e o Vinext. **Perde para o Bun puro**: 0,92× num
  núcleo e 0,76× com 16 threads (Bun puro não tem roteador nem hidratação).
- **Server Components: a vantagem encolhe muito.** No modo `rsc: true` o
  oxact fica só **1,6× o Next e o Vinext** na página pesada num núcleo (1,3–1,7×
  com 16 threads), e o Flight da pesada só 1,4–1,5× (com 16 threads, 1,08× o
  Vinext, quase empate). O custo é o mesmo nos três: renderizar o Flight e depois o
  HTML a partir dele, em JS. O `rsc: true` custa ~6,7× o SSR padrão do próprio
  oxact. Na página leve o custo fixo menor ainda dá 6–7×.
- **ISR**: o HTML sai do Rust sem tocar no V8: 28–45× o Next e o Vinext, igual
  nos dois modos.
- **Vinext x Next**: praticamente empatados no SSR num núcleo; com 16 threads o
  Vinext rende 27% mais na pesada e 40% mais no Flight; o ISR do Vinext é 55% mais
  rápido num núcleo. Memória e subida parecidas.
- **Recursos**: o oxact tem a menor memória com 16 threads (6,5× menos que o
  Next) e a subida mais rápida; num núcleo, o Bun puro usa um pouco menos (144 MB
  contra 149 MB).
- A rodada anterior desta página (2026-11-22, sem Vinext, 10 s por medição e
  carga 9,97 no início) está no histórico do git: pesada 706 req/s num núcleo,
  leve 25,8 mil, ISR 31,6 mil, todos dentro de ±5% dos números acima.

## Onde o oxact perde (ou quase empata)

- **Página leve contra o Bun puro**: 0,92× num núcleo, 0,76× com 16 threads.
- **Server Components sem cache**: o `rsc: true` é só 1,3–1,7× o Next e o Vinext
  na página pesada e quase empata com o Vinext no Flight com 16 threads (1,08×);
  contra o React Router e o Node puro, que fazem SSR simples, perde (0,3×).
- **Build**: 1,33 s contra 0,59 s do React Router (Vinext 2,26 s, Next 3,28 s).
- **Artefato de deploy**: o maior (115 MB, 49 MB empacotado), por levar o
  runtime com o V8; o React Router fica em 2,6 MB empacotado (com Node no servidor).
- **HMR**: empata com o React Router (72 ms contra 68 ms).
- **JS de página interativa**: 65 KB é menos que os 113–117 KB do Next e do
  Vinext, mas é o React DOM: não há o salto das páginas estáticas (0 contra ~115 KB).
- **SSE**: no máximo 64 streams abertos por isolate (veja WebSocket e SSE).
- **Memória com 1 núcleo**: 149 MB contra 144 MB do Bun puro.

## Compressão do HTML dinâmico

O HTML renderizado a cada requisição sai comprimido pelo `Accept-Encoding`
(brotli q4, zstd 3 ou gzip 1), em streaming e com flush a cada pedaço. Duas
medições: o custo de CPU por página, isolado, e o req/s no loopback.

### Custo de CPU por página

`OXACT_BENCH_HTML=pagina.html cargo test --release -p oxact-server
compress_cost -- --ignored --nocapture` (menor tempo de 30 repetições, numa
thread; 2026-11-21, Ryzen 7 5700X3D). "Streaming" comprime em pedaços de 8 KiB
com flush em cada um, como no SSR.

| Página pesada (80.028 bytes) | Tempo | Tamanho | Streaming |
|---|---:|---:|---:|
| brotli q4 (padrão) | 324 µs | 3.687 B (4,6%) | 392 µs, 3.836 B |
| brotli q5 | 501 µs | 3.202 B (4,0%) | 573 µs, 3.202 B |
| zstd 3 (padrão) | 71 µs | 4.964 B (6,2%) | 88 µs, 5.315 B |
| gzip 1 (padrão) | 95 µs | 9.809 B (12,3%) | 127 µs, 10.025 B |
| gzip 3 | 300 µs | 5.815 B (7,3%) | 331 µs, 5.880 B |
| gzip 5 | 350 µs | 5.527 B (6,9%) | 379 µs, 5.443 B |

Renderizar a página pesada custa ~1,36 ms de CPU (735 req/s num núcleo). O
brotli q4 soma ~25% a isso e corta o HTML de 78 KB para 3,6 KB; o zstd soma ~5%
e deixa 4,8 KB. O flush por pedaço custa ~15% de CPU e alguns bytes a mais.

Na página leve (551 bytes) o brotli custaria 24 µs, quase o mesmo que
renderizar a página inteira (~29 µs), para economizar 245 bytes. Por isso
respostas completas abaixo de 1 KiB (`--compression-min-bytes`) saem cruas.

### Req/s no loopback

Na rodada principal (`BENCH_ROUNDS=3 BENCH_COMPRESSION=1 benchmarks/run.sh 64 5`, 2026-11-22), todos os
alvos. Os cenários `*-navegador` mandam `Accept-Encoding: gzip, deflate, br, zstd`;
o alvo `oxact (--compression off)` recebe o mesmo header e responde cru. O KB
por resposta é o que trafega. Mediana de 3 rodadas, 1 núcleo:

| Página pesada, 1 núcleo | req/s | KB/resp |
|---|---:|---:|
| sem `Accept-Encoding` | 731 | 78,0 |
| navegador, `--compression off` | 727 | 78,0 |
| navegador → brotli q4 | 567 | 3,7 |
| só zstd | 679 | 4,9 |
| só gzip (nível 1) | 678 | 9,6 |

Com o header de navegador, os outros também comprimem (Next, Vinext e React
Router; Node e Bun puros, não): Next 62 req/s (15,9 KB), Vinext 62 (13,8 KB),
React Router 172 (5,3 KB), `rsc: true` 103 (3,7 KB). O oxact com brotli fica
9,2× o Next e o Vinext e 3,3× o React Router nesse cenário. Comprimir custa ao
oxact 22% do req/s na pesada; ao Next, 7%, e ao Vinext, 9% (o render deles
domina).

A página leve não muda (fica abaixo do limiar): 26,1 mil req/s com o header de
navegador contra 27,6 mil com `--compression off`. No Next e no Vinext a leve
cai 12% e 46% com o header (eles comprimem até respostas pequenas).

### Leitura

- No loopback a compressão só custa: com brotli, ~20% menos req/s na página
  pesada. Numa rede real é o contrário: 78 KB a 10 Mbit/s levam ~63 ms; 3,6 KB,
  ~3 ms. Por isso a compressão fica **ligada por padrão**.
- Quem já comprime na frente (CDN, proxy) desliga com `--compression off` e
  recupera a CPU.
- O zstd dá quase o mesmo ganho com um quinto da CPU do brotli. O servidor
  prefere o brotli quando o cliente aceita os dois (melhor tamanho); se a CPU
  for o gargalo, preferir o zstd é a primeira coisa a ajustar.
- Em streaming, cada pedaço é comprimido e enviado na hora: o shell e os
  Suspense não esperam o fim da página (teste
  `streaming_compression_flushes_each_chunk`). Uma página que termina numa
  rodada só sai num corpo único, comprimido antes de sair: o tempo de comprimir
  soma ao primeiro byte (curl na página pesada, sem carga: 2,3 ms cru, 4,3 ms
  com brotli, 3,8 ms com zstd), e a transferência fica 20× menor.

## Histórico

| Mudança | Pesada, 1 núcleo | Leve, 1 núcleo |
|---|---:|---:|
| SSR com `renderToReadableStream` (web streams)¹ | 220 | 17.354 |
| SSR com `renderToPipeableStream` ([ADR-0008](adr/0008-ssr-com-renderizador-de-streams-do-node.md))¹ | 420 | 20.623 |
| Menos custo fixo por requisição¹ | 498 | 29.470 |
| Preso a 1 CPU de verdade, HTTP compartilhado | ~390 | ~10.000 |
| Preso a 1 CPU, HTTP na thread do isolate ([ADR-0009](adr/0009-onde-o-http-roda.md)) | 519 | 16.913 |
| Build de strings do React, immediates nativos, sem promise por requisição ([ADR-0011](adr/0011-ssr-com-a-build-de-strings-do-react.md)) | 673 | 28.903 |
| HTTP direto no hyper e na thread do isolate, GC sem promoção, menos trabalho do React ([ADR-0012](adr/0012-http-na-thread-do-isolate-por-padrao.md)) | 686 | 34.541 |

¹ Nessas rodadas o "1 núcleo" do oxact era 1 isolate, mas o HTTP usava
outras CPUs; Node e Bun ficavam num núcleo só. A partir da linha 4 todos ficam
presos a uma CPU.

A troca do renderizador foi medida no próprio Node: a mesma página cai de 371
para 204 req/s com `renderToReadableStream` no lugar de `renderToPipeableStream`.

## Fase 14: telemetria e `after()`

Custo da observabilidade no caminho quente (2026-11-21, Ryzen 7 5700X3D):
1 isolate preso na CPU 0, gerador nas CPUs fora do núcleo 0, 16 conexões,
5 rodadas intercaladas de 3 s, mediana. A métrica principal é a **CPU do
servidor por requisição** (`utime + stime` de `/proc/<pid>/stat`, todas as
threads, inclusive a do exportador e a do log): a máquina tinha outros
agentes rodando, e o req/s variava até 2× entre rodadas. Base: a `main` com as
Fases 12 e 14B (`737e0e5`).

| Cenário | main | desligado | OTel (100%) | OTel (0% amostrado) | `--access-log json` |
|---|---:|---:|---:|---:|---:|
| Página leve, µs de CPU/req | 38,5 | 40,4 (+4,7%) | 52,4 (+36%) | 49,1 (+27%) | 40,8 (+6%) |
| Página pesada, µs de CPU/req | 1.431 | 1.417 (−1%) | 1.372 (−4%) | 1.419 (−1%) | 1.400 (−2%) |
| ISR (HIT), µs de CPU/req | 30,2 | 29,5 (−2,5%) | 38,7 (+28%) | 37,3 (+23%) | 31,8 (+5%) |
| Página leve, req/s | 25.950 | 24.785 | 19.034 | 20.421 | 24.492 |
| ISR (HIT), req/s | 32.982 | 33.841 | 25.690 | 26.584 | 31.195 |

Leitura:

- **Desligado** fica no ruído desta máquina: na página pesada e no ISR, igual
  ou melhor que a `main`; na leve, as rodadas se sobrepõem (média +2,9%, cerca
  de 1,5 µs). Dois experimentos (sem o escopo da requisição no JS e sem a
  sondagem da fila do `after()` no laço do isolate) ficaram iguais, então não
  há um ponto do código a culpar.
- O que custava de verdade estava no subscriber de logs: um `filter_fn` por
  camada dá interesse "às vezes" a todo callsite, e cada `debug!` desligado do
  hyper e do tokio passava a ser avaliado em toda requisição (−12% na página
  leve). Hoje todo filtro é estático (`EnvFilter`, `Targets`), inclusive o da
  camada do MCP do dev, que tinha o mesmo problema.
- **Ligado**, cada span custa alguns microssegundos (atributos, ids, fila do
  exportador, protobuf na thread do exportador): ~14 µs na página leve
  (requisição e render). Amostrar 0% economiza só o envio, porque o
  `tracing-opentelemetry` monta os spans antes da decisão. Na página pesada o
  render domina e a diferença some.
- **Log de acesso**: ~2 µs por requisição. A primeira versão acordava a thread
  escritora a cada linha e custava +72%; agora a thread grava em lote a cada
  25 ms.
- **Binário** (release, `strip`): 96,35 MB → 99,27 MB (+2,92 MB, +3,0%). O
  Redis (`fred`) responde por 1,76 MB e fica atrás da feature `redis` (ligada
  no binário); sem ela, +1,18 MB (OTel, `after()`, disco e log de acesso).

## Testado e descartado

- **Um servidor HTTP por isolate com muitas CPUs**: com 8 threads, mesma vazão
  e p99 pior na página leve (7,5 × 4,9 ms). Fica só para até 2 CPUs (ADR-0009).
- **TextEncoder próprio para o React**: +4% na página pesada; saiu com a build
  de strings (ADR-0011), que não codifica nada em JS.
- **Flags de GC do V8** (`--single-threaded-gc`, heap jovem de 1 a 64 MB): sem
  ganho além do ruído, antes e depois do ADR-0011.
- **Contar bytes UTF-8 numa op nativa ou com regex**: o custo era o número de
  chamadas (uma por pedaço de HTML), não o laço.
- **Vários processos de 1 isolate** em vez de um processo com vários: 3% a mais
  com 4 núcleos e menos com 8; fica um processo só.
- **Flags de JIT** (`--max-opt=2`, menos inlining, sem Maglev), **huge pages**
  no heap do V8 e no mimalloc, **heap jovem fixo** (2–8 MB): ganho nenhum ou
  dentro do ruído.
- **Tirar os `bootstrapModules` do React** e emitir as tags à mão: ganho máximo
  de ~6% no render, com risco de atrasar a hidratação em páginas com streaming.

## Ciclo de desenvolvimento e deploy

Reproduzível com `node benchmarks/dev.mjs` (oxact, Next, Vinext e React
Router; opções no topo do arquivo:
`--rounds`, `--edits`, `--only`, `--skip`, `--chrome`, `--compress`). Saída em
`benchmarks/results/dev-latest.md` (tabela) e `dev-latest.json` (amostras cruas e
medianas por métrica e por framework, mais uma lista plana `rows` para gráficos).

### Método

- Mesmas páginas do benchmark de SSR (`benchmarks/shared/`), nos apps do
  oxact, do Next, do Vinext e do React Router. Rodadas intercaladas (cada
  rodada passa por todos os frameworks, em ordem rotativa; 3 nesta medição);
  mediana, mínimo e máximo. Tempo de parede.
- **Build limpo**: apaga a saída e os caches do framework (`dist/` e
  `node_modules/.vite` no oxact; `.next/` inteiro, com `.next/cache`, no Next;
  `dist/` e `node_modules/.vite` no Vinext; `build/`, `.react-router/` e
  `node_modules/.vite` no React Router) e roda
  `oxact build` (e `build --binary`), `next build`, `vite build` (Vinext) e
  `react-router build`.
- **Rebuild**: muda o texto do `<h1>` da página e builda de novo sem apagar nada.
- **Dev**: do início do processo (`oxact dev`, `next dev`, `react-router dev`)
  até o 1º 200 em `/` com a página no HTML, e até a página hidratada num Chromium
  headless (o código do cliente também compilado). "Frio" apaga os caches de dev
  (`node_modules/.vite`, `.next/`); "morno" sobe de novo logo depois, com eles.
- **HMR**: da gravação do arquivo até o `<h1>` novo na tela (MutationObserver no
  Chromium via CDP, como em `tests/smoke/hmr.mjs`); 10 edições depois de 1 de
  aquecimento, sem nenhuma recarga completa nos três.
- **Deploy**: build limpo → montar o artefato → `tar --zstd` → extrair numa pasta
  vazia → iniciar e esperar o 1º 200. O artefato é o que vai para o servidor:
  - oxact: o executável de `build --binary` (dispensa Node no servidor);
  - Next: `output: "standalone"` mais `.next/static` copiado para dentro, a forma
    que a documentação do Next indica para servidor próprio (ligado só nesta
    medição, por `BENCH_NEXT_STANDALONE` em `next.config.ts`);
  - Vinext: `output: "standalone"` (o `dist/standalone` com `server.js`, o build e
    o `node_modules` de produção), servido com `node server.js`;
  - React Router: `build/`, `package.json` e o `node_modules` de produção feito
    com `pnpm deploy --prod` (do store local, sem rede), servido com
    `react-router-serve`.

### Resultados (2026-11-22, Ryzen 7 5700X3D)

`node benchmarks/dev.mjs --rounds 3 --edits 10`. Node 24.18, Next.js 16.4.6
(Turbopack), Vinext 1.4.6, React Router 8.5.1, Vite 8.3.8, React 19.3.1, Chrome
headless 153, commit `c49b1db`
([dev-latest.md](../benchmarks/results/dev-latest.md)). Mediana de 3 rodadas
(HMR: de 10 edições); carga média de 1,67 no início, com o lock de benchmark:

| | oxact | Next.js 16 | Vinext 1.4 | React Router 8 |
|---|---:|---:|---:|---:|
| Build de produção limpo | 1,33 s (`--binary`: 1,43 s) | 3,28 s | 2,26 s | **0,59 s** |
| Rebuild após mudar uma linha | 1,34 s (`--binary`: 1,41 s) | 1,79 s | 2,32 s | **0,59 s** |
| Dev: até o 1º 200, frio / morno | 0,91 / 0,82 s | 1,96 / 1,97 s | 1,99 / 1,93 s | 0,86 / 0,82 s |
| Dev: até a página hidratada, frio / morno | **1,17 / 1,08 s** | 2,52 / 2,53 s | 2,83 / 2,76 s | 1,19 / 1,14 s |
| HMR: gravação → tela (p95) | 72 ms (86) | 296 ms (311) | 391 ms (416) | **68 ms** (158) |
| Artefato de deploy | 115,4 MB, 1 arquivo | 46,2 MB, 1.308 arquivos | 72,4 MB, 3.143 arquivos | **15,7 MB**, 1.313 arquivos |
| Artefato empacotado (zstd) | 48,6 MB | 18,8 MB | 25,4 MB | **2,6 MB** |
| Deploy sem o build (montar + tar + extrair + iniciar) | **0,38 s** | 0,61 s | 0,65 s | 0,49 s |
| … dos quais iniciar até o 1º 200 | **87 ms** | 363 ms | 226 ms | 221 ms |
| Deploy com o build | 1,78 s | 3,84 s | 2,88 s | **1,07 s** |

Os apps agora têm também as rotas `/interativa` e `/imagem` (com o PNG de 7,1 MB):
por isso os artefatos cresceram em relação à rodada anterior (oxact 104,9 →
115,4 MB, com o PNG e as 30 variantes AVIF/WebP embutidas; Next 38,0 → 46,2 MB).
O build limpo do oxact não apaga o cache de imagens
(`node_modules/.cache/oxact`): com ele frio, a capa custa ~3 s a mais uma vez.

### Leitura

- **Build e rebuild: o React Router ganha** (0,59 s). O Vinext, que usa o mesmo
  Vite 8, leva 2,26 s (três ambientes: RSC, SSR e cliente, mais a análise das
  rotas); o oxact leva 1,33 s (Vite cliente e servidor, snapshot do V8,
  assets em brotli); o Next, 3,28 s limpo e 1,79 s com o `.next/cache`.
- **Dev**: oxact e React Router empatam (~0,9 s até o 1º 200, ~1,1–1,2 s até
  a página hidratada); Next e Vinext levam ~2×–2,5×.
- **HMR**: oxact e React Router em ~70 ms; Next ~296 ms e Vinext ~391 ms
  (nos dois a página é Server Component: veja abaixo).
- **Deploy**: o oxact manda um arquivo só, sem Node nem `node_modules`, e sobe
  em 87 ms (16 isolates). Em troca, **é o maior artefato**: 115 MB (49 MB
  empacotado), quase tudo o runtime com o V8, contra 2,6 MB empacotados do React
  Router, 18,8 do Next e 25,4 do Vinext — que precisam de Node instalado no
  servidor (o executável do Node 24 sozinho tem ~120 MB, fora da conta).
  Empacotar e extrair também levam mais tempo. Com o build, o deploy inteiro do
  React Router é o mais rápido (1,07 s contra 1,78 s).

### O que não é comparável

- **No Next e no Vinext a página é um Server Component** (sem `"use client"`),
  então o "HMR" deles é recompilar no servidor e buscar o payload RSC de novo, não
  Fast Refresh de um componente cliente. Nos outros dois a página inteira hidrata e o Fast
  Refresh troca o módulo no navegador. Um componente cliente no Next deve ser
  mais rápido; não foi medido.
- **O `next build` faz checagem de tipos** (~0,4 s nesta página); os outros dois
  não rodam o `tsc` no build.
- **O 1º 200 do dev não mede o mesmo trabalho**: no Vite (oxact e React Router)
  só o módulo de servidor está compilado nessa hora, o cliente compila quando o
  navegador pede; o Next compila a rota na 1ª requisição. Por isso há também a
  linha "até a página hidratada".
- **O rebuild do oxact não tem cache**: nesta configuração o Vite não usa
  cache persistente de build, e o oxact refaz o snapshot do V8 a cada build;
  o tempo é o de um build limpo. O Next reaproveita o `.next/cache`.
- **O tamanho do artefato depende do que já está no servidor**: o do oxact
  inclui o runtime inteiro; os do Next e do React Router supõem Node instalado.
  Num segundo deploy só o oxact manda o runtime de novo.
- Páginas mínimas e um app só: em apps grandes o tempo de build passa a ser
  dominado pelo bundler, e os números mudam.

## Bytes por rota: JS, CSS e imagem (2026-11-22)

`node benchmarks/bytes.mjs 3`: Chromium headless 153 com cache vazio, janela de
1280×800 e DPR 1; os recursos vêm do Resource Timing e os bytes comprimidos são
calculados sobre o corpo cru (gzip 9 e brotli 11, o que um CDN serviria), para não
depender da compressão de cada servidor. Brutos em `results/bytes.json` (chave
`bytes` do `latest.json`). KB em brotli:

| Rota | oxact (SSR) | oxact (`rsc: true`) | Next.js 16 | Vinext 1.4 |
|---|---:|---:|---:|---:|
| `/leve` (estática): JS | **0** | **0** | 112,4 (5 arquivos) | 117,1 (6) |
| `/` (pesada, sem interação): JS | **0** | **0** | 112,4 (5) | 117,1 (6) |
| `/` : HTML | **2,7** | **2,7** | 8,1 | 8,5 |
| `/interativa` (um contador): JS | 65,3 (3) | **64,7** (2) | 112,7 (6) | 117,4 (7) |
| `/interativa`: CSS (2,1 KB cru) | 0,65 inline | 0,65 (`<link>`) | 0,65 (`<link>`) | 0,65 (`<link>`) |
| `/imagem`: JS | **0** | — | 117,4 (6) | 129,9 (7) |

- **Páginas sem interação**: o oxact detecta no build que a rota não tem
  estado nem handlers e não manda JS nenhum, nos dois modos. O Next e o Vinext
  mandam ~115 KB de runtime (React, roteador, cliente RSC) em toda rota do App
  Router, mesmo sem nenhum componente cliente.
- **No HTML**, o Next e o Vinext repetem o payload RSC inline (193–197 KB crus na
  página pesada, para hidratar); comprimido fica 8 KB contra 2,7 KB.
- **Página interativa**: 65 KB (React DOM e o runtime do oxact) contra 113 KB
  no Next e 117 KB no Vinext, 0,58× e 0,56×. O React DOM é a maior parte
  desses 65 KB; é onde há menos a ganhar.
- **CSS**: igual nos quatro (é a mesma folha); o oxact põe o CSS pequeno da
  rota inline no HTML (uma requisição a menos no caminho crítico) no modo SSR;
  no `rsc: true` ainda vai em `<link>` (13.7 no PLANO).

Imagem da rota `/imagem`, a mesma capa de 2400×1600 (PNG de 7,1 MB) com o
componente de cada um e `sizes="(max-width: 48rem) 100vw, 48rem"`. Os três geram o
mesmo `srcset` (640 a 3840 w), e o navegador pede a de 828 w:

| | oxact `<Image>` | Next `next/image` | Vinext (`next/image` do vinext) |
|---|---:|---:|---:|
| Formato servido ao navegador | AVIF | WebP | **PNG original** |
| Bytes baixados | **11,9 KB** | 42,9 KB | 7.126 KB |
| Mesma largura em WebP | 42,3 KB | 42,6 KB | — |
| 1ª resposta, cache de imagens vazio | **1,6 ms** (gerada no build) | 170 ms (sharp na hora) | 24 ms |
| Respostas seguintes (cache) | 1,5 ms | 2,2 ms | 15 ms |

- O oxact gera as variantes no build (30 variantes AVIF e WebP desta imagem,
  3,2 s de CPU com o cache frio; com o cache em `node_modules/.cache`, nada) e
  serve do disco ou do executável. O Next otimiza na 1ª requisição de cada
  largura (170 ms) e guarda em `.next/cache/images`.
- O Next serve WebP por padrão; com `images.formats: ["image/avif", "image/webp"]`
  ele também mandaria AVIF (não medido aqui; o encoder AVIF do sharp é mais lento
  que o de WebP). Na mesma largura em WebP os dois empatam (42 KB).
- **O Vinext em Node não otimiza**: o `next/image` dele monta o `srcset`, mas o
  endpoint devolve o PNG original de 7,1 MB para qualquer largura. A otimização
  dele só existe no Cloudflare Workers (Images), e o README lista a otimização no
  build como lacuna conhecida.
- O ruído sintético comprime muito em AVIF; numa foto real o AVIF fica maior,
  mas a ordem entre os três é a mesma.

## Assets: só o necessário (Fase 12, 2026-11-21)

Mesma máquina. "Antes" é o commit `6797c33` (sem a Fase 12); "depois", este
branch. Os dois com o binário em release e o `examples/hello`.

Página de medição (`benchmarks/assets/pagina.mjs`): duas fotos geradas por
script, com ruído para parecerem fotos (PNG de 2400×1600 com 7,1 MB e de
1600×1067 com 3,2 MB). Antes, com `<img>` e o PNG original; depois, com
`<Image priority placeholder="blur" sizes=…>` e `<Image width={384}>`. Medido
com `benchmarks/assets/medir.mjs`: Brave headless, cache desligado, rede
limitada a 10 Mbit/s com 40 ms de RTT, janela de 1280×800, mediana de 5 rodadas.

| Página | | LCP | `load` | HTML | JS | CSS | Imagens |
|---|---|---:|---:|---:|---:|---:|---:|
| `/bench-fotos` (2 fotos) | antes | 8.312 ms | 8.291 ms | 1,9 KB | 66,9 KB | 0,7 KB | 10.320 KB |
| | **depois** | **336 ms** | **181 ms** | 4,6 KB | **0** | **0** (inline) | **15,6 KB** |
| `/docs/guia/rotas` (texto) | antes | 180 ms | 279 ms | 1,6 KB | 66,8 KB | 0,7 KB | — |
| | **depois** | **144 ms** | **128 ms** | 1,6 KB | **0** | **0** (inline) | — |
| `/` (interativa) | antes | 180 ms | 374 ms | 2,8 KB | 67,8 KB | 0,7 KB | — |
| | depois | 136 ms | 378 ms | 3,3 KB | 68,1 KB | **0** (inline) | — |

- **Imagens**: a capa sai em AVIF a 828 px (o `sizes` pede 768 px), 11,9 KB.
  O ruído sintético comprime muito em AVIF; uma foto real fica maior, mas a
  proporção (MB → dezenas de KB) é a mesma de qualquer otimizador. O LCP cai
  de 8,3 s para 0,34 s porque a imagem certa é pedida já no `<head>` (preload
  com `fetchpriority=high`) e pesa 600× menos.
- **JS**: 9 das 13 rotas do `hello` passaram a sair sem nenhum JS, pela
  detecção automática. Antes só `/precos` (com `hydrate = false` manual).
- **CSS**: o CSS das rotas do `hello` tem menos de 1 KB e vai inline: uma
  requisição a menos no caminho crítico. O HTML cresce o tamanho do CSS.
- **SSR**: `/sobre` e `/docs/guia/rotas` num núcleo (`oxact-loadgen`, 64
  conexões, 5 s): 19.736 → 19.461 e 21.669 → 21.063 req/s, dentro do ruído de
  uma rodada (±3%). O custo novo por requisição é o header `Link` e a injeção
  no `<head>`, ambos calculados uma vez por rota.

Tempo de build (`oxact build`, release, 16 threads):

| | Tempo | Observação |
|---|---:|---|
| Antes (sem imagens otimizadas) | 1,5 s | |
| Depois, cache frio | 6,1 s | 4 imagens, 100 variantes AVIF/WebP em 4,6 s (23 s de CPU) |
| Depois, cache quente | 1,2 s | variantes do cache em disco, 52 ms |

O AVIF em Rust puro (rav1e) é a parte cara: medido com
`cargo run --release -p oxact-assets --example velocidade`, 2400×1600 →
1080 px leva ~770 ms com uma thread na velocidade 9 (a mesma qualidade da 7 na
metade do tempo). O build paraleliza por variante e guarda tudo em
`node_modules/.cache/oxact/images` pelo hash do arquivo.

Executável (release, `strip`): 87,8 MB → 94,1 MB (+6,3 MB, +7%), com rav1e,
libwebp e os decodificadores. Compilar a CLI em release com as dependências
novas levou 1 min 47 s neste `target/` (as demais já estavam compiladas).

## Server Components (ADR-0014)

Contra o Next e o Vinext (App Router), na rodada principal acima: o `rsc: true` faz
1,6× o req/s deles na página pesada num núcleo, 6–6,5× na leve, 1,4–1,5× no Flight
da pesada (1,08× o Vinext com 16 threads) e 29–45× com ISR. Os três pagam o mesmo
trabalho (Flight e depois HTML a partir dele, em JS); a diferença na página
pesada é o runtime, não o modelo. No SSR padrão (sem Flight), o oxact faz
6,7× o próprio `rsc: true`.

O modo `rsc: true` contra o SSR padrão, e o SSR padrão deste ciclo contra a
`main` anterior (`981552b`), nas mesmas páginas, com `benchmarks/rsc.sh 64 10 3`
e os binários copiados para fora do `target/`. A tabela e a leitura estão no
[ADR-0014](adr/0014-react-server-components.md#números-da-implementação-2026-11-21);
o bruto, em `results/rsc-raw.tsv`.

Em resumo:

- o SSR padrão não piorou (0,85×–1,07× de CPU por requisição com 8 threads,
  para os dois lados);
- o RSC custa 6–8× o CPU do SSR por requisição sem cache (pesada: 10,9 ms
  contra 1,6 ms num núcleo; leve: 275 µs contra 36 µs);
- com ISR os dois modos saem do Rust sem tocar no V8 (31 mil e 19 mil req/s
  num núcleo, dentro do ruído).

## PPR e aquecimento (Fase 15)

Máquina: Ryzen 7 5700X3D. Binário de release copiado para fora do `target/`.
Três rodadas, com a ordem dos cenários girando; entre parênteses, o mínimo e o
máximo das rodadas. Brutos em `results/ppr-raw.tsv` e `results/warm-raw.tsv`.
O aquecimento (`warm.mjs`, 2026-11-21) rodou com 4 isolates nos núcleos 0–3 e a
máquina compartilhada com outros agentes (load average de 4 a 16).

### Shell grande e um buraco lento ([ADR-0017](adr/0017-ppr-nativo.md))

`benchmarks/ppr.mjs 3 5 16` (2026-11-22, carga 1,93 no início): a tabela pesada
do benchmark (300 linhas) como shell e um buraco que espera 50 ms. No
oxact, a mesma página em três rotas: PPR (`/ppr`), SSR com streaming
(`/ppr-ssr`, o shell sai antes do Suspense) e ISR (`/ppr-isr`). No Next 16, o PPR
de verdade (`cacheComponents: true`, app `benchmarks/next-ppr-app`, com o buraco
em `<Suspense>` lendo `connection()`) e o SSR com streaming (`force-dynamic`). No
Vinext, só o SSR com streaming: PPR e Cache Components são lacuna conhecida
dele. Cada servidor num núcleo (CPU 0; 1 isolate, 1 processo Node), cliente em
Node nos outros. "Série" é uma requisição por vez com o `Accept-Encoding` de um
navegador (cada servidor escolhe a compressão); "16 conexões" mede a CPU do
servidor por requisição (somada em toda a árvore de processos). Mediana de 3
rodadas (mín–máx); bruto em `results/ppr-raw.tsv` e `results/ppr.json`.

| Alvo | Cenário | TTFB p50, série (ms) | TTFB p50, sem compressão | Completo p50 (ms) | req/s, 16 conexões | CPU/req (ms) |
|---|---|---:|---:|---:|---:|---:|
| oxact | **PPR** | **0,58** (0,58–0,60) | **0,16** | 51,0 | 302 | **0,70** |
| oxact | SSR com streaming | 2,03 | 1,64 | 53,2 | 298 | 2,12 |
| oxact | ISR (mesma página para todos) | 0,08 | 0,10 | 0,09 | 16.155 | 0,03 |
| Next.js 16 | **PPR** (`cacheComponents`) | 1,59 (1,50–1,87) | 1,16 | 59,0 | 66 | 14,9 |
| Next.js 16 | SSR com streaming | 15,3 (11,1–16,4) | 13,7 | 56,6 | 58 | 17,2 |
| Vinext 1.4 | SSR com streaming | 13,0 (12,4–13,8) | 12,4 | 57,0 | 65 | 15,4 |

Leitura:

- **Contra o PPR do Next**, o do oxact entrega o primeiro byte 2,7× antes
  (7× sem compressão) e gasta **21× menos CPU** por requisição. O Next também
  serve o shell pronto (TTFB de 1,6 ms contra 15 ms do SSR dele), mas para
  completar a resposta roda o React inteiro de novo (14,9 ms de CPU, quase o
  mesmo que o SSR): com 16 conexões num núcleo, ele faz 66 req/s, e o TTFB sobe
  para 29 ms na fila.
- No oxact, o PPR dá **3,5× o TTFB** do SSR com brotli e **3× menos CPU**: o
  shell não é renderizado, só o buraco (e a árvore até ele, no `resume`).
- O que sobra no TTFB do PPR com brotli (0,4 ms) é comprimir o shell a cada
  resposta: o nonce muda, então o shell não pode ir pré-comprimido como no
  ISR. Sem CSP, ou com segmentos pré-comprimidos (zstd aceita frames
  concatenados), daria para tirar; fica para depois.
- O tempo até o conteúdo completo é o do buraco em todos (50 ms + o resto).
  Com 16 conexões, os ~300 req/s do oxact são o limite do buraco de 50 ms,
  não da CPU; no Next e no Vinext o limite é a CPU (~60 req/s).
- A medição anterior (2026-11-21, 4 isolates nos núcleos 0–3, só oxact) está
  no histórico do git: PPR 0,80 ms e 1,17 ms de CPU, SSR 2,65 e 2,80.

### Taxa de HIT depois de um restart

`benchmarks/warm.mjs 3 5 16`: tráfego Zipf (s = 1) sobre 1000 URLs de ISR
(`/produto/[id]`, a página pesada). O primeiro servidor grava o `warm.json` no
SIGTERM; os seguintes sobem com uma cópia dele (ou vazio, "frio") e recebem o
mesmo tráfego por 5 s com 16 conexões.

| Restart | Boot até responder (ms) | HIT nas 500 primeiras | HIT no 1º s | HIT em 5 s | p99 (ms) |
|---|---:|---:|---:|---:|---:|
| frio | 39 (39–39) | 57% (56–58%) | 87% (86–87%) | 98% | 5,96 (5,80–6,39) |
| `warm.json`, top 100 | 208 (205–208) | 73% (72–74%) | 89% (89–89%) | 98% | 5,80 (5,79–6,16) |
| `warm.json`, top 1000 | 1226 (1216–1236) | **100%** | **100%** | **100%** | 4,03 (3,86–4,26) |

Leitura:

- Com o arquivo cobrindo o que recebe tráfego, o primeiro acesso depois do
  restart já é HIT, e o p99 dos primeiros segundos cai um terço.
- O custo é o boot: cerca de 1,2 ms por URL com 4 isolates (renderizar e
  comprimir para o ISR). O `budgetMs` (padrão 10 s) limita; com `0`, o
  aquecimento roda em segundo plano e o boot não espera.
- Com top 100 sobre 1000 URLs, o ganho fica no topo (57% → 73% nas 500
  primeiras): os MISS que sobram são da cauda longa, que nenhum top N pequeno
  cobre. `top` deve acompanhar o número de URLs quentes.
- Contar os hits não pesa no caminho quente: ISR HIT num núcleo, 64 conexões,
  70,7/72,5/71,0 mil req/s sem `warm` contra 73,4/62,9/71,1 mil com `warm`
  (a rodada de 62,9 mil teve p99 de 39 ms, ruído da máquina).

## WebSocket, SSE e restart sem downtime (Fase 15)

**Só oxact**: Next e Vinext não têm WebSocket nos route handlers, então não
há comparação.
Build de release, Ryzen 7 5700X3D, servidor e cliente na mesma máquina, sem
`taskset`. Os testes são `benchmarks/ws.mjs 10000 5` (com 1 isolate,
`--workers 1`; 2026-11-22, carga 1,0 no início; `results/ws.json`) e
`tests/smoke/handoff.mjs` (2026-11-21).

| Medida | Resultado |
|---|---:|
| Conexões paradas num isolate | 10 000, todas respondendo |
| Memória por conexão parada (RSS) | 16,4 KiB (68 → 228 MiB com 10 000) |
| Abertura (com o `open` no JS de cada uma) | ~1 600/s, limitada pelo cliente Node abrindo 500 de cada vez |
| Eco num isolate (64 conexões, 16 mensagens em voo, 64 bytes) | 61 mil mensagens/s, servidor a 104% de CPU |
| Fan-out de um tópico para 1 000 inscritos | 846 mil entregas/s, servidor a 98% de CPU |
| SSE: route handler com `ReadableStream`, 64 clientes, eventos de 64 bytes (16 a cada 1 ms por cliente) | 461 mil eventos/s, servidor a 44% de CPU (limitado pelo timer, não pela CPU) |
| SSE: streams abertos ao mesmo tempo por isolate | **64**; o 65º fica sem resposta |
| Handoff: instância nova aceitando nos sockets herdados | ~50 ms após o spawn |
| Handoff: a antiga drena e sai | 0,1–2 s (o máximo é o prazo das keep-alive ociosas) |
| Pedidos falhados em 2 handoffs com 24 clientes em carga | **0** (4 rodadas, ~110–166 mil pedidos cada) |

### Leitura

- **Eco:** cada mensagem é um evento no isolate (JSON de ida e volta e a
  chamada ao JS). O teto do eco é o isolate, não o socket. Com N isolates, as
  conexões se espalham pelas threads.
- **SSE tem um teto de 64 streams por isolate:** cada resposta em streaming
  ocupa uma das 64 renderizações simultâneas do isolate
  (`Limits::max_inflight_per_isolate`), e a 65ª requisição espera na fila sem
  resposta enquanto as outras estiverem abertas. Para SSE com muitos clientes,
  hoje, use WebSocket (o hub não tem esse limite) ou mais isolates. Também: um
  `ReadableStream` cujo `pull` enfileira sem esperar nada monopolizou o isolate
  num teste (o servidor parou de atender o resto); não investigado.
- **Fan-out:** não passa pelo JS por inscrito. O hub em Rust copia a mesma
  mensagem para as filas, e cada conexão escreve em lote.
- **Memória:** o padrão do tungstenite (128 KiB de leitura e 128 KiB de
  escrita por conexão) dava ~150 KiB por conexão parada; com buffers de
  4 KiB, que crescem sob demanda, caiu para ~16 KiB.

## Orçamentos no CI

- SSR por núcleo ≥ 1,5× o Next (`BENCH_ASSERT=1 benchmarks/run.sh`).
- HMR p95 < 100 ms (`tests/smoke/hmr.mjs`).
- Tamanho (`scripts/budgets.mjs`): JS inicial ≤ 80 KB brotli, bundle de servidor
  ≤ 1 MB, snapshot ≤ 8 MB e, por rota, JS ≤ 100 KB, CSS ≤ 30 KB e fontes ≤
  150 KB (os limites de `oxact({ budgets })`). O `oxact build` confere
  também as imagens de cada rota.
