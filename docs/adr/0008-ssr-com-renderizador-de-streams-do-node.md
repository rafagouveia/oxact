# ADR-0008: SSR com o renderizador de streams do Node do React

- Status: Substituído por [ADR-0011](0011-ssr-com-a-build-de-strings-do-react.md)
- Data: 2026-11-19

## Contexto

O React tem duas versões do renderizador de servidor (Fizz):

- `react-dom/server.edge` (`renderToReadableStream`): entrega o HTML por um
  `ReadableStream` de bytes. Cada bloco passa pela fila do stream e por uma
  promise até ser lido.
- `react-dom/server.node` (`renderToPipeableStream`): chama `write(bloco)` num
  destino no formato de um Writable do Node, sem fila e sem promise.

O runtime nasceu com a versão edge, por ser só APIs Web (ADR-0007). O
benchmark comparativo mostrou o custo: na página pesada (tabela de 300 linhas),
o oxact fazia 220 req/s por núcleo, contra 385 do React Router e 371 do
Node puro. O próprio Node com `renderToReadableStream` cai para 204 req/s, ou
seja, o motor não era o problema: a API era.

## Decisão

1. O SSR usa `renderToPipeableStream`. O destino que o React recebe é um
   objeto mínimo (`write`, `end`, `destroy`, `on`) cujo `write` chama direto a
   op que entrega o bloco ao Rust. Com o buffer cheio, `write` devolve `false`
   e os blocos seguintes esperam em ordem até o `drain` (backpressure).
2. Os módulos do Node que esse arquivo do React importa (`util`, `crypto`,
   `async_hooks`, `stream`) são trocados, só para imports de dentro do
   `react-dom` e só no ambiente de servidor, por versões mínimas
   (`packages/vite/shims/`, usadas pelo Vite e pelo build nativo do ADR-0010):
   - `AsyncLocalStorage` sobre o `AsyncVariable` do runtime;
   - `createHash` determinístico (só para a chave de `useActionState`);
   - `stream.Readable` que falha (só as APIs de pré-render para stream do Node
     o usam).
3. `Buffer.byteLength` e `setImmediate` viram funções locais no arquivo do
   React. O `setImmediate` vem da ponte do runtime e agrupa, num único timer,
   tudo o que foi agendado na mesma volta do event loop.
4. Nada disso aparece para o código da aplicação: continuam sem existir
   `setImmediate`, `Buffer` ou `process` globais, e o ADR-0007 segue valendo.

## Consequências

- Página pesada: 220 → 420 req/s por núcleo (1,9×), à frente do React Router
  e do Node puro. Página leve: 17,4 mil → 20,6 mil req/s.
- O framework depende de detalhes internos do `react-dom/server.node` (os
  módulos que ele importa e a forma das chamadas de `Buffer.byteLength`). Uma
  atualização do React pode mudar isso; o build falha cedo se um import novo
  do Node aparecer, e os testes de ponta a ponta cobrem o resto.
- Backpressure, cliente que desconecta, `notFound`/`redirect` dentro de
  Suspense e HMR foram verificados no novo caminho.

## Alternativas descartadas

- **Manter `renderToReadableStream`** — só APIs Web, mas ~1,9× mais lento na
  página pesada.
- **Compatibilidade com Node completa (`deno_node`)** — resolveria os imports
  sem shims, mas é o que o ADR-0007 descartou: runtime maior e mais superfície.
- **Ler o `ReadableStream` de outro jeito (leitor BYOB, blocos maiores)** — o
  custo está dentro do React e da máquina de web streams, não na leitura.
