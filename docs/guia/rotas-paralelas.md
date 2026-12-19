# Rotas paralelas e interceptadas

Slots (@modal, @feed) que o layout recebe como props, default.tsx, e rotas interceptadas ((.), (..), (...)) para abrir uma página num modal sem perder a URL.

No site: `/docs/rotas-paralelas`.

Rotas paralelas deixam um layout mostrar várias páginas ao mesmo tempo, cada
uma num **slot**. Rotas interceptadas usam um slot para abrir uma página
"por cima" da atual (o modal da foto) quando a navegação vem de dentro do
app, e a página cheia quando a URL é aberta direto. As convenções são as do
App Router do Next.

## Slots

Uma pasta `@nome` ao lado de um `layout.tsx` é um slot. Ela não entra na URL:
o layout recebe o conteúdo dela na prop `nome`, além de `children`.

```text
app/painel/
├── layout.tsx          recebe children, feed e equipe
├── page.tsx            /painel (children)
├── default.tsx         children quando a URL só existe num slot
├── @feed/
│   ├── page.tsx        /painel no slot feed
│   ├── loading.tsx     loading só do slot
│   └── default.tsx
└── @equipe/
    ├── config/page.tsx /painel/config no slot equipe
    ├── error.tsx       error só do slot
    └── default.tsx
```

```tsx app/painel/layout.tsx
import type { LayoutProps } from "@oxact/client";

export default function Painel({ children, feed, equipe }: LayoutProps<"feed" | "equipe">) {
  return (
    <div className="grade">
      <main>{children}</main>
      <aside>{feed}</aside>
      <aside>{equipe}</aside>
    </div>
  );
}
```

Cada slot casa a URL por conta própria, com as pastas de dentro dele
(`[id]`, `[...x]`, grupos), e pode ter `layout.tsx`, `loading.tsx` e
`error.tsx` próprios: um erro no slot fica no slot, o resto da página segue.
A página de um slot pode ter `page.server.ts` com `loader`.

## default.tsx é obrigatório

Todo slot precisa de um `default.tsx`, como no Next 16. É o que o slot mostra
quando a URL não casa nenhuma página dele. Sem o arquivo, o build falha:

```text
painel/@feed: falta default.tsx. Todo slot precisa de um (como no Next 16): é o que ele mostra quando a URL não casa nenhuma página dele
```

Uma URL que só existe num slot (`/painel/config`, acima) usa o `default.tsx`
da pasta do slot para o `children`. Sem ele, o build também avisa.

## O que o slot mostra

| Situação | O slot mostra |
|---|---|
| Carregamento da página (abrir o link, recarregar) | a página do slot que casa a URL, senão o `default.tsx` |
| Navegação no cliente, com uma página do slot para a URL | essa página |
| Navegação no cliente, sem página do slot para a URL | **o que já mostrava**, com o estado (o contador não zera) |
| Voltar e avançar | exatamente o que a entrada do histórico mostrava |

O histórico guarda, por entrada, o que cada slot mostrava. Por isso voltar
restaura a tela inteira, e recarregar cai na regra do carregamento.

## Rotas interceptadas

Dentro de um slot, uma pasta que começa com `(.)`, `(..)`, `(..)(..)` ou
`(...)` **intercepta** outra rota:

| Prefixo | Intercepta |
|---|---|
| `(.)foto` | `foto` no mesmo nível do slot |
| `(..)foto` | `foto` um segmento acima |
| `(..)(..)foto` | dois segmentos acima |
| `(...)foto` | `/foto`, a partir da raiz de `app/` |

Os níveis contam segmentos de URL: grupos `(x)` e slots `@x` não contam.

```text
app/galeria/
├── layout.tsx                       recebe children e modal
├── page.tsx                         /galeria
├── foto/[id]/page.tsx               /galeria/foto/1 (a página cheia)
└── @modal/
    ├── default.tsx                  nada (o modal fechado)
    └── (.)foto/[id]/
        ├── page.tsx                 /galeria/foto/1 dentro do modal
        └── page.server.ts           loader do modal
```

```tsx app/galeria/@modal/(.)foto/[id]/page.tsx
import { useRouter } from "@oxact/client";

export default function FotoModal({ params, data }: { params: { id: string }; data: { titulo: string } }) {
  const router = useRouter();
  return (
    <dialog open onClose={() => router.back()}>
      <h2>{data.titulo}</h2>
      <button onClick={() => router.back()}>Fechar</button>
    </dialog>
  );
}
```

- Clicando num `<Link href="/galeria/foto/1">` dentro da galeria, a foto abre
  no slot `modal`; a lista continua montada, com o estado, e a URL muda.
- Abrindo `/galeria/foto/1` direto, recarregando ou compartilhando o link, sai
  a página cheia (`foto/[id]/page.tsx`).
- **Voltar fecha o modal** (a entrada anterior tinha o slot no `default`); avançar o reabre.

A rota interceptada precisa existir como página de verdade: sem
`foto/[id]/page.tsx`, o build falha (recarregar daria 404).

> **Fechar o modal ao navegar para outra página.**
> Na navegação no cliente, o slot sem página para a nova URL mantém o que
> mostrava, então um link comum para outra página deixa o modal aberto (como no
> Next). Para fechar, crie uma página que pega tudo e devolve `null`:
> `@modal/[...todo]/page.tsx`.

## No servidor e na segurança

- O SSR renderiza cada slot com a página que casa a URL ou o `default`, com
  os loaders. A interceptação só existe na navegação no cliente.
- Na navegação, os dados de um slot vêm de `/_oxact/data?url=...&slot=...`,
  que passa pelos redirects, pelo `proxy.ts` e pelas policies da URL, como a
  página. A policy de uma rota interceptada é a da rota de verdade (a página
  cheia): ponha a `policy` no layout ou no `page.server.ts` dela.
- Uma página com slots sempre leva o JS do router (a detecção de "página sem
  JS" a mantém hidratada).

## No modo RSC

Com `rsc: true`, os slots funcionam no carregamento e em cada navegação (o
slot mostra a página que casa a URL ou o `default`, com `loading` e `error`).
**A interceptação e a memória do slot na navegação não**: o link para a foto
abre a página cheia, e o slot sem página para a nova URL volta ao `default`.
O motivo é de segurança: no RSC o servidor renderiza a árvore inteira, e
aceitar do navegador "o que cada slot mostrava" faria o servidor renderizar
URLs que não passaram pelo proxy. No modo SSR (o padrão), cada URL de slot
passa pelo mesmo portão da página.

## Migrando do Next

| Next | oxact |
|---|---|
| `app/@modal/...` | igual |
| `default.js` (obrigatório no 16) | `default.tsx`, igual (obrigatório) |
| `(.)`, `(..)`, `(..)(..)`, `(...)` | igual, só dentro de um slot |
| intercepting route fora de slot | não suportado (ponha num `@slot`) |
| `@slot` dentro de `@slot` | não suportado |
| `template.tsx` | não existe (o layout não remonta; use `key` no componente) |
| `route.ts` dentro de slot | não suportado |
| `default.js` aninhado dentro do slot | só o da raiz do slot |
| intercepting no modo RSC | não (veja acima) |
| build nativo (`--native`) | recusa `@slot` e `(.)` com erro: use o build com o Vite |
| `npx oxact migrate` | mantém as pastas, cria o `default.tsx` que faltar e aponta interceptação fora de slot ([Migrar do Next.js](migrar-do-next.md)) |
