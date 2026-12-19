# ADR-0011: SSR com a build de strings do React e um event loop sem esperas

- Status: Aceito
- Data: 2026-11-19
- Substitui: [ADR-0008](0008-ssr-com-renderizador-de-streams-do-node.md)

## Contexto

Com o ADR-0008 (`react-dom/server.node`), o oxact já era o mais rápido na
página pesada, mas perdia na página leve para o Node puro em cluster e para o
Bun puro. A medição separou três custos que não eram do React em si:

1. **O `setImmediate` da ponte era um timer de 0 ms.** Um timer espera o
   próximo milissegundo: cada renderização levava ≥ 1 ms de relógio por rodada
   do React. Com uma renderização por vez, o isolate fazia 467 req/s. Sob carga
   a vazão escondia isso, mas ~64 renderizações ficavam empilhadas no isolate,
   e o GC copiava os objetos de todas a cada coleta.
2. **Uma promise por requisição para detectar o cliente desconectado.**
   `op_rr_closed` resolvia também no fim normal da resposta e abortava o
   `AbortController` com um `DOMException` (que captura stack) em toda
   requisição.
3. **A escrita em bytes do `server.node`.** O React converte cada tag, atributo
   e texto para UTF-8 num `Uint8Array` de 4 KB, com um `subarray` novo por
   pedaço. No perfil da página leve, isso era ~26% do tempo de JS, e o GC mais
   ~20%.

O React publica uma build oficial que escreve strings: `react-dom/server.bun`
(é o motivo de o Bun ser rápido na página leve). Ela tem `renderToPipeableStream`,
renderiza o shell num microtask, chama `write(string)` e `flush()` no destino e
não usa `AsyncLocalStorage`.

## Decisão

1. **SSR com `react-dom/server.bun`.** O destino junta as strings que o React
   escreve e, a cada `flush`, entrega o texto numa chamada só (`op_rr_text`).
   O V8 já entrega o texto em UTF-8 para o Rust: não há `Uint8Array`,
   `TextEncoder` nem cópia em JS. Backpressure e cliente desconectado seguem
   como antes (`op_rr_text_async`, evento `close`).
2. **Patch mínimo no arquivo do React**, no build (Vite e build nativo):
   - `setTimeout(fn, 0)`, usado só para agendar trabalho, vira o immediate da
     ponte; com atraso, segue o timer global;
   - `Buffer.byteLength(chunk, "utf8")` vira `chunk.length`. O React usa esse
     número só como heurística de streaming (separar um Suspense grande em
     outro pedaço). Contar bytes custava ~10% da página pesada. O HTML gerado
     é o mesmo.
   - O build falha se o arquivo usar outra API do Node, como no ADR-0008.
3. **`setImmediate` da ponte na fila nativa do `deno_core`** (fase "check" do
   event loop, logo depois dos microtasks), sem timer.
4. **Cliente desconectado verificado pelo Rust.** O worker confere a cada
   50 ms, só com renderizações ativas, se o lado HTTP soltou a resposta, e aí
   aborta o sinal no JS. Não sobra promise, `DOMException` nem evento por
   requisição.
5. **Uma renderização sem nada pendente falha na hora.** Antes, a promise de
   desconexão mantinha o event loop vivo e uma promise que nunca resolve
   esperava o timeout de 30 s; agora vira 500 imediatamente ("a renderização
   parou sem concluir").
6. Shims que ficaram sem uso saem: `async_hooks` (a build não usa
   `AsyncLocalStorage`) e o `encodeInto` em JS do `util`. Continuam `util`,
   `crypto` e `stream`, mínimos.

## Consequências

Medido com os servidores presos a CPUs (`benchmarks/run.sh`, ver
[BENCHMARKS.md](../BENCHMARKS.md)):

- Página leve: 16,9 mil → 28,9 mil req/s num núcleo (empata com o Bun puro);
  56 mil → 99 mil com 8 threads (Node puro em cluster: 63 mil).
- Página pesada: 519 → 673 req/s num núcleo; 1,7 mil → 2,5 mil com 8 threads.
- Fragmento em cache (`<Cached>`): 2,8 mil → 7,4 mil req/s num núcleo.
- Latência de uma requisição sozinha: o isolate deixou de esperar timers
  (467 → 16 mil req/s com uma renderização por vez).

Riscos:

- Continuamos dependentes de um arquivo interno do `react-dom`, agora o
  `server.bun`. A superfície do patch é menor que a do ADR-0008 (duas trocas,
  sem `AsyncLocalStorage` nem `crypto`), e o build falha cedo se mudar.
- A build é publicada para o Bun; uma mudança de comportamento específica do
  Bun nela nos afeta. O teste de ponta a ponta (hidratação, Suspense,
  `notFound`/`redirect`, backpressure, desconexão) cobre o caminho usado.
- Com `chunk.length`, texto não ASCII conta menos bytes nas heurísticas de
  streaming: um Suspense com muito texto acentuado pode ir junto do shell em
  vez de num pedaço separado. Não muda o HTML.

## Alternativas descartadas

- **Manter `server.node` e trocar só o encoder** — o custo está na máquina de
  `Uint8Array` do React (um `subarray` por pedaço e um buffer de 4 KB por
  rodada), não no encoder; já tínhamos um `encodeInto` em JS (+4%).
- **Contar bytes UTF-8 numa op nativa** — o React chama a função para cada
  pedaço; o custo era o número de chamadas, não o laço.
- **Flags de GC do V8** (`--single-threaded-gc`, tamanho do heap jovem) —
  medidas antes e depois da troca, sem ganho além do ruído.
- **Menos renderizações simultâneas por isolate** — com o timer, reduzir o
  limite derrubava a vazão; com os immediates nativos, deixou de ser preciso.
