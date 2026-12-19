# ADR-0017: PPR nativo, com o shell no cache do Rust e o resume no isolate

- Status: Aceito
- Data: 2026-11-21
- Relacionados: [ADR-0011](0011-ssr-com-a-build-de-strings-do-react.md),
  [ADR-0014](0014-react-server-components.md),
  [ADR-0015](0015-config-em-oxact-config-ts.md)

## Contexto

Uma página de loja, de painel ou de conteúdo com um crachá do usuário é quase
toda igual para todos, mas tem um ou dois trechos por requisição (sessão,
carrinho, preço por cookie). Até aqui havia três saídas, e nenhuma servia:

- **ISR** guarda a página inteira, mas nunca de quem tem sessão;
- **SSR com streaming** manda o shell antes do Suspense, mas renderiza o shell
  a cada requisição (a tabela pesada do benchmark custa ~1,4 ms de CPU);
- **`<Cached>`** guarda trechos, mas a página continua sendo renderizada.

O Next resolve isso com PPR e Cache Components: o shell estático sai de uma
CDN, e só os buracos rodam. O preço é a matriz de cache (`"use cache"`,
`cacheLife`, `updateTag`, `refresh`, `unstable_cache`), que mudou três vezes e
vazou dados entre usuários em novembro de 2026 (GHSA-mfr8-8qww-v76h, ver
[catálogo externo](../pesquisa/2026-11-catalogo-externo.md), seção 4.1). O
[MAPA-RECURSOS](../MAPA-RECURSOS.md) (seções 3.3, 4 e 6) pede o PPR sem copiar
essa matriz.

O React 19.3 tem as peças: `prerender` (em `react-dom/static`) aborta numa
hora escolhida e devolve o HTML do shell (`prelude`) e o estado adiado
(`postponed`); `resume` renderiza só o que foi adiado. A build de strings que
usamos (`react-dom/server.bun`, ADR-0011) tem os dois, mas o `server.bun.js`
não reexporta o `prerender`, e o `prerender` ignora o `nonce`.

## Decisão

1. **Opt-in por rota**: `export const ppr = true` no `page.server.ts`. O
   `cache` da rota, se houver, dá o prazo, as tags e a `query` do shell; sem
   ele, o shell vale até um `revalidatePath`/`revalidateTag` ou um build novo.
2. **Os buracos são marcados pelo acesso à requisição.** No prerender do
   shell, `useSession()`, `headers()`, `cookies()` e `connection()` suspendem
   para sempre (uma promise que nunca resolve); `<Dynamic>` faz o mesmo sem
   ler nada. O prerender aborta depois de uma volta do event loop e o React
   adia o que ainda espera: o `<Suspense>` (ou `<Dynamic>`) mais próximo vira
   buraco. Dado que resolve só com microtasks (`cache.wrap` com HIT,
   `"use cache"`, `<Cached>`) entra no shell; se a passada começou cálculos de
   cache, o prerender espera por eles e roda de novo (até três passadas), para
   o dado entrar no shell em vez de virar buraco.
3. **Segurança por construção.** O prerender roda num invoke que só recebe a
   URL canônica (a query fora da lista da rota some), o marcador do nonce e os
   módulos do cliente. Não há sessão, headers nem cookies para vazar. No
   loader e no `generateMetadata`, ler a requisição é **erro** (eles rodam no
   prerender). Algo fora de um `<Suspense>` que lê a requisição faz o shell
   não completar: **erro de build** com a lista das rotas e do que foi lido.
4. **O shell fica no Rust** (`crates/server/src/ppr.rs`), no mesmo cache das
   páginas ISR, com as tags da rota e a tag do caminho. Na requisição, o Rust
   manda o shell no primeiro byte, sem rodar JS, e em paralelo despacha o
   `resume` ao isolate com o estado guardado, a sessão, os headers e o nonce.
   Os buracos entram no mesmo stream, comprimidos junto. A resposta é
   `private, no-store` e leva `x-oxact-cache: HIT|STALE` e
   `x-oxact-ppr: resume`.
5. **O nonce da CSP é por resposta.** O build passa a repassar o `nonce` ao
   `prerender` (patch de uma linha no `react-dom`, conferido no build); o Rust
   pede o prerender com um marcador aleatório de 128 bits e guarda as posições
   dele no shell. Ao enviar, troca o marcador pelo nonce da resposta, sem
   procurar no HTML. O `resume` recebe o nonce de verdade.
6. **Sem shell, SSR.** Na primeira visita (e depois de uma invalidação) a
   resposta é o SSR inteiro (MISS), que também ensina ao Rust que a rota tem
   PPR; o shell é pré-renderizado em segundo plano, um por URL. Velho, é
   servido e refeito atrás, como no ISR.
7. **A sessão dos buracos chega com eles**: o resume escreve
   `self.__oxact_session` antes dos buracos, e a hidratação deles usa essa
   sessão (o shell não tem nenhuma).
8. **Modo RSC: erro claro**, no build (o plano do SSG falha com as rotas) e no
   log do dev. O PPR com Flight exigiria guardar e reler Flight no servidor,
   o padrão do GHSA-xqc2 que o ADR-0014 proíbe.
9. **Em dev**, nada é guardado: cada requisição faz o prerender e o resume,
   para o erro aparecer na hora.

## Alternativas descartadas

- **Marcar buracos só com um componente (`<Dynamic>`)** — fácil de esquecer
  um `cookies()` fora dele, e aí o dado iria para o shell. Com a detecção pelo
  acesso, esquecer vira buraco ou erro de build, nunca vazamento.
- **`React.unstable_postpone`** — não existe na build estável do React 19.3.
- **Guardar o shell no JS** (um `Map` por isolate) — o shell não sairia antes
  de o isolate atender, e cada isolate teria a sua cópia.
- **Shell no build, para toda rota** — o build normal confere o shell, mas não
  o guarda: rotas com parâmetro sem `generateStaticParams` seriam a maioria, e
  o shell no primeiro acesso já é barato. O aquecimento pelo tráfego
  (Fase 15) cobre o restart.
- **Procurar o marcador do nonce a cada resposta** — as posições ficam
  guardadas; a troca é uma cópia.
- **Copiar `cacheLife`/`updateTag`/`refresh` do Next** — o `"use cache"` daqui
  é só açúcar sobre `cache.wrap` e o cache de fragmento, com `cacheLife` e
  `cacheTag`, e os três estados visíveis (HIT, STALE, MISS).

## Consequências

- Página com sessão e shell estático: o TTFB cai para o de um HIT do ISR, e a
  CPU por requisição passa a ser só a dos buracos (números em
  [BENCHMARKS.md](../BENCHMARKS.md#ppr-e-aquecimento-fase-15)).
- O app precisa pôr o que lê a requisição dentro de `<Suspense>`/`<Dynamic>`
  (o crachá do usuário no layout, por exemplo). O build aponta onde.
- `notFound()`/`redirect()` dentro de um buraco não mudam o status (o shell já
  saiu com 200), como num Suspense em streaming. No loader, funcionam: o
  prerender que não dá 200 não vira shell.
- `<Script>` e Speculation Rules do `<head>` vêm do shell; os que um buraco
  registrar não entram.
- Dependemos de mais um detalhe interno do `react-dom` (o `nonce` do
  `prerender` e o export); o build falha se a forma mudar, e o teste de
  unidade confere o arquivo instalado.
- O shell é um item do cache compartilhado: com o `CacheStore` da Fase 14A
  (Redis ou disco), ele segue a mesma camada do ISR (L1 e L2, com o hash do
  build), e a rota com PPR chega às outras réplicas como as rotas ISR.
- Draft mode (Fase 15D) desliga o PPR, o warm e o `"use cache"` na
  requisição; o shell é um por locale.
- No handoff (Fase 15A), as URLs quentes passam pelo socket de controle e a
  instância nova aquece antes do "pronto".
