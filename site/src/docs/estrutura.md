---
titulo: Arquivos do projeto
descricao: O papel de cada arquivo e pasta especial de app/, do vite.config.ts e dos scripts do package.json.
---

Nesta página você vê o que cada arquivo de um app faz. Clique num arquivo da
árvore para ler o papel dele e um trecho de exemplo.

<div data-widget="arvore"></div>

## A pasta `app/`

Cada pasta de `app/` é um segmento da URL. Uma pasta vira rota quando tem um
`page.tsx`. Os arquivos especiais podem terminar em `.tsx`, `.ts`, `.jsx` ou
`.js`. Qualquer outro arquivo é um módulo comum: pode ficar ao lado da página
sem virar rota.

```text
app/
├── layout.tsx            # obrigatório: renderiza <html>
├── page.tsx              # /
├── not-found.tsx         # página 404
├── error.tsx             # erro de renderização no navegador
├── globals.css
├── _db/                  # pasta privada: não vira rota
│   └── index.ts
├── (marketing)/          # grupo: não entra na URL
│   └── precos/page.tsx   # /precos
└── tarefas/
    ├── layout.tsx        # envolve /tarefas e as subpastas
    ├── loading.tsx       # fallback de Suspense
    ├── page.tsx          # /tarefas
    ├── page.server.ts    # loader, cache e hydrate (só no servidor)
    ├── actions.ts        # "use server"
    └── [id]/page.tsx     # /tarefas/42
```

### `layout.tsx`

Envolve as páginas da pasta e das subpastas. Recebe `children` e `params`. O
layout de `app/` é obrigatório e renderiza `<html>`, `<head>` e `<body>`: sem
ele o build falha.

```tsx app/layout.tsx
import { type LayoutProps, Link } from "@oxact/client";
import "./globals.css";

export const metadata = { title: "Meu app" };

export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="pt-BR">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body>
        <nav>
          <Link href="/">Início</Link>
        </nav>
        {children}
      </body>
    </html>
  );
}
```

### `page.tsx`

A página da rota. Exporta um componente `default`, que recebe `params`,
`searchParams` (um `URLSearchParams`) e `data` (o que o loader devolveu). O
código vai para o servidor e para o navegador.

### `page.server.ts`

Só existe no servidor: o navegador nunca importa este arquivo. Pode exportar:

| Export | O que faz |
|---|---|
| `loader` | Função que busca os dados da página. Recebe `params`, `searchParams`, `url` e `session`. Veja [Dados e banco](dados). |
| `cache` | Liga o ISR: `{ revalidate: 30, tags: ["tarefas"] }`. Veja [Cache e ISR](cache). |
| `hydrate` | `false` faz a página sair só com HTML e CSS, sem JS. |

### `actions.ts` com `"use server"`

Um arquivo que começa com `"use server"` define server actions. Cada export
precisa ser criado com `action()`, com um schema Zod e uma policy. No navegador,
o arquivo vira um stub que faz `POST` para o servidor: o código e os imports
dele (banco, segredos) nunca chegam ao cliente. O nome `actions.ts` é só
convenção; o que conta é a diretiva. Veja [Server actions](actions).

### `loading.tsx`

Vira o `fallback` de um `<Suspense>` em volta do conteúdo da pasta, dentro do
layout dela. Aparece enquanto algo abaixo suspende, por exemplo um componente
que usa `use(promessa)`. No SSR, o HTML do fallback sai primeiro e o conteúdo
chega depois, no mesmo streaming.

### `error.tsx`

Fronteira de erro da pasta, no navegador. Recebe `error` e `reset`. Trata erros
de renderização na navegação no cliente e depois da hidratação. No SSR, um erro
fora de um `loading.tsx` (ou `<Suspense>`) responde `500` com uma página de
erro padrão.

```tsx app/error.tsx
import type { ErrorProps } from "@oxact/client";

export default function Erro({ error, reset }: ErrorProps) {
  return (
    <main>
      <h1>Algo deu errado</h1>
      <p>{error.message}</p>
      <button type="button" onClick={reset}>Tentar de novo</button>
    </main>
  );
}
```

### `not-found.tsx`

A página 404. Só o arquivo da raiz (`app/not-found.tsx`) é usado. Ela aparece
quando nenhuma rota casa com a URL ou quando a página ou o loader chama
`notFound()`. Sem esse arquivo, o framework mostra uma página 404 simples.

### `globals.css`

CSS importado pelo layout raiz. Qualquer CSS importado por um arquivo de rota
entra no `<head>` já no SSR, inclusive o importado por componentes da rota.
Veja [Estilos e assets](estilos).

### Pastas privadas `_x`

Pastas que começam com `_` não viram rota. Use para código compartilhado:
`_components/`, `_db/`, `_lib/`. Pastas que começam com `.` e `node_modules`
também são ignoradas.

### Grupos `(x)`

Uma pasta entre parênteses organiza rotas sem entrar na URL:
`app/(marketing)/precos/page.tsx` responde em `/precos`. O grupo pode ter o
próprio `layout.tsx`.

## `vite.config.ts`

O app é um projeto Vite. O plugin `oxact()` lê `app/`, gera a tabela de
rotas e os pontos de entrada do cliente e do servidor. Você não escreve código
de inicialização.

```ts vite.config.ts
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), oxact()],
});
```

O plugin aceita uma opção, `appDir`, para usar outra pasta de rotas no lugar de
`app`. Outros plugins do Vite entram na mesma lista, como o do Tailwind (veja
[Estilos e assets](estilos)).

## `package.json`

Use os scripts do app gerado. A CLI não lê arquivos `.env`. Defina as [variáveis](configuracao) no terminal.

```bash
$ DATABASE_URL=sqlite:app.db npm run dev
$ npm run build
$ npm run build:binary
$ npm start
```

As dependências do template:

| Pacote | Para quê |
|---|---|
| `@oxact/client` | API das páginas: `Link`, hooks, `notFound`, `redirect`, tipos |
| `@oxact/server` | Servidor: `action`, `db`, `cache`, `revalidateTag` |
| `@oxact/router` | Rotas e navegação (usado pelo `client`) |
| `@oxact/vite` | Plugin do Vite |
| `@oxact/cli` | O comando Oxact e o binário da plataforma |
| `react`, `react-dom`, `zod` | React 19 e os schemas das actions |
