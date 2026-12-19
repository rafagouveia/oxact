# Só o necessário

Página sem interação sem JS, chunks e CSS por rota, CSS crítico inline com teto, <Script>, Speculation Rules, header Link, orçamento por rota e oxact build --analyze.

Nesta página você vê o que o oxact deixa de mandar ao navegador, e como
conferir. O orçamento do build é uma estimativa. A rede mostra o custo real.

## Quando o SSR dispensa hidratação

O build Vite remove os caminhos da árvore de navegação de slots e de idiomas
quando o app não os usa. Sem as constantes do plugin, o cliente preserva os
caminhos completos. O [modo RSC](rsc.md) tem outra decisão de hidratação.

No build, o plugin olha o grafo de módulos de cada rota (página, layouts e
`loading`, e tudo que eles importam, inclusive de `node_modules`). Se nada
usar estado, efeitos, refs, handlers `on*`, componentes de classe, APIs do
navegador (`window`, `document`, `addEventListener`…), server actions ou
`"use client"`, a rota sai **sem nenhum JS**: sem o bundle de hidratação, sem
`modulepreload`. Os `Link` viram `<a>` comuns.

```bash
$ oxact build --analyze
  rota (KB em brotli)                 JS       CSS    fontes     imagens  hidrata
  /                                 65.0       0.4       0.0         0.0  sim (useState em app/page.tsx)
  /precos                            0.0       0.4       0.0         0.0  não
  /midia                             0.0       0.9       1.1         4.7  não
```

A detecção é conservadora: na dúvida, hidrata. Errar mandando JS é melhor que
quebrar uma página interativa. O próprio framework fica de fora da análise (um
`Link` tem `onClick`, mas numa página estática basta o `<a>`).

`export const hydrate` no `page.server.ts` sempre vence:

```ts app/painel/page.server.ts
export const hydrate = true; // força a hidratação
```

Para desligar a detecção no app todo: `oxact({ autoHydrate: false })` ou
`OXACT_AUTO_HYDRATE=0` no build. Em `oxact dev` toda página hidrata
(o HMR precisa do cliente).

> **Aviso: O que a detecção não vê**
>
> Um handler montado por string (`props["on" + nome]`) ou um módulo que só mexe
> no DOM sem usar `window`/`document` escapam da análise. Nesses casos, marque o
> componente com `"use client"` ou exporte `hydrate = true`.

## Chunks e CSS por rota

Cada página e cada layout é um chunk próprio. O HTML de uma rota tem
`modulepreload` só dos chunks que ela importa, e o CSS só do que os seus
módulos importam: não existe uma folha global com o CSS de todas as páginas.
O `--analyze` mostra a lista e o peso de cada módulo.

## CSS crítico inline, com teto

Se todo o CSS da rota couber em **14 KB em brotli** (a primeira janela do TCP),
ele vai inline num `<style>` no `<head>`. Acima disso, tudo vai em `<link>`.
Nunca os dois.

- Ao hidratar e ao navegar no cliente, a folha que veio inline não é baixada de
  novo.
- O teto vale por página: o CSS não se multiplica por rota como no
  `inlineCss` do Next.

```ts vite.config.ts
oxact({ inlineCss: 8 * 1024 }); // ou false para sempre usar <link>
```

## Scripts de terceiros: `<Script>`

```tsx app/layout.tsx
import { Script } from "@oxact/client/script";

<Script src="https://www.googletagmanager.com/gtag/js?id=G-X" strategy="afterInteractive" />
<Script src="/widget-chat.js" strategy="lazyOnload" onLoad={() => console.log("pronto")} />
<Script src="/polyfill.js" strategy="beforeInteractive" />
```

| Estratégia | Quando carrega |
|---|---|
| `beforeInteractive` | `<script>` no `<head>`: roda antes da hidratação. |
| `afterInteractive` (padrão) | Depois que a página fica interativa (sem JS: no `DOMContentLoaded`). |
| `lazyOnload` | No ocioso, depois do `load`. |

O mesmo `src` sai uma vez só por página, mesmo usado em vários componentes, e
não roda de novo ao navegar de volta para a rota. Numa página sem hidratação,
um carregador de poucas linhas faz o papel do cliente. O nonce da CSP da
resposta vai nos scripts automaticamente (ou pela prop `nonce`).

## Speculation Rules

Nas páginas sem JS, o servidor coloca um `<script type="speculationrules">`:
no Chromium, passar o mouse num link já busca a próxima página. Nas páginas que
hidratam, quem faz isso é o prefetch do `Link`, que busca os módulos da rota;
baixar também o HTML seria baixar duas vezes.

Links com `prefetch={false}` (que viram `data-no-prefetch`), `rel="nofollow"`,
`download` ou `target="_blank"` ficam de fora.

```ts vite.config.ts
oxact({ speculation: "prerender" }); // ou false
```

## Header `Link` (103 Early Hints)

A resposta do SSR leva um header `Link: rel=preload` com o CSS da rota (se não
foi inline), as fontes e a imagem `priority`:

```text
link: </assets/rrfont-inter-latin-….woff2>; rel=preload; as=font; type="font/woff2"; crossorigin, </_oxact/image?url=…&w=3840&q=75>; rel=preload; as=image; fetchpriority=high; imagesrcset="…"; imagesizes="…"
```

Uma CDN como a Cloudflare guarda esse header e responde as próximas
requisições com `103 Early Hints`: o navegador começa a baixar a fonte e a
imagem antes de o HTML chegar.

## Orçamento por rota

O `oxact build` estima, por rota, os bytes de transferência de JS, CSS, fontes e
imagens e avisa o que passar do limite:

```bash
  rotas                      12    (8 sem JS, 1 acima do orçamento)
    aviso: /painel: JS 132.4 KB passa do orçamento de 100 KB
```

```ts vite.config.ts
oxact({ budgets: { js: 80 * 1024, css: 20 * 1024, fonts: 100 * 1024, images: 300 * 1024 } });
```

Com `oxact build --strict-budgets` (ou `budgets.strict`), o estouro vira
erro. No CI, `node scripts/budgets.mjs dist` confere os mesmos números.

## `oxact build --analyze`

Mostra a tabela por rota no terminal e grava `dist/analyze.html`, com o peso de
cada módulo de JS e de cada CSS, fonte e imagem, rota por rota.

## Onde configurar

Os exemplos acima usam `oxact({ ... })` no `vite.config.ts`, mas o lugar
recomendado é o `oxact.config.ts`, com os mesmos campos no topo
(`inlineCss`, `autoHydrate`, `speculation`, `budgets`, e `images`). Se os dois
existirem, o plugin vence campo a campo; variáveis de ambiente e flags do build
vencem os dois (veja [Configuração](configuracao.md)).

## Conferir o orçamento

Rode `oxact build --analyze --strict-budgets`. Abra `dist/analyze.html`
ou leia `dist/client/.vite/oxact.json`. O HTML tem legenda e cabeçalhos
de linha e coluna. A estimativa por módulo é anterior à minificação.
Somar esses valores não reproduz o tráfego.

| Campo da rota | Interpretação |
|---|---|
| `autoHydrate: false` | Hidratação dispensada. Confira scripts próprios separadamente. |
| `autoHydrate: true` | O build prevê hidratação ou ela foi forçada. |
| `autoHydrate: null` | Veja `reason`. Pode ser RSC automático ou detecção SSR desligada. |
| `jsPotential: true` | `js` inclui grupos de cliente possíveis no RSC e suas dependências estáticas. |

Uma rota RSC pode exceder o limite estrito mesmo que uma visita não baixe JS.
Compare a coluna JS do relatório (Brotli quando disponível) com arquivos
medidos na mesma codificação. Registre o HTML, o Flight inline e os imports
disparados por interação separadamente, sem somar o inline duas vezes.
Regras declarativas de especulação não executam JS. O app ainda pode incluir
scripts próprios. Nunca desative a hidratação para esconder o custo de um controle.
