---
titulo: Estilos
descricao: CSS global, CSS Modules, Tailwind v4, imagens e a pasta public, e como o CSS e os arquivos chegam ao navegador em dev e em produção.
---

Nesta página você adiciona CSS e imagens a um app e entende como eles são
servidos: no SSR, em dev e em produção, com compressão e cache.

Os estilos passam pelo Vite. O que funciona num projeto Vite com React funciona
aqui; o Oxact garante que o CSS de cada rota já esteja no `<head>` do HTML
do servidor, sem piscar a página sem estilo.

## CSS global

Importe o arquivo num layout ou numa página:

```tsx app/layout.tsx
import "./globals.css";
```

O CSS importado pelo layout raiz vale em todas as páginas. O importado por uma
página ou por um layout de pasta só entra nas rotas que usam esse arquivo.

## CSS Modules

Arquivos `*.module.css` geram classes com nome único, então não colidem entre
componentes:

```css app/tarefas/cartao.module.css
.cartao {
  border: 1px solid #ddd;
  border-radius: 8px;
  padding: 1rem;
}
```

```tsx app/tarefas/cartao.tsx
import estilos from "./cartao.module.css";

export function Cartao({ children }: { children: React.ReactNode }) {
  return <div className={estilos.cartao}>{children}</div>;
}
```

O HTML do servidor já sai com a classe gerada (`_cartao_ftoxn_1`, por exemplo)
e o CSS correspondente no `<head>`.

## Tailwind v4

O Tailwind entra pelo plugin oficial do Vite. Instale:

:::pm
npm install -D tailwindcss @tailwindcss/vite
:::

Adicione o plugin ao `vite.config.ts`:

```ts vite.config.ts
import tailwindcss from "@tailwindcss/vite";
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tailwindcss(), react(), oxact()],
});
```

Importe o Tailwind no CSS global:

```css app/globals.css
@import "tailwindcss";
```

Pronto: as classes funcionam nas páginas e no SSR.

```tsx app/page.tsx
export default function Inicio() {
  return <main className="p-8 text-lg font-semibold">Olá</main>;
}
```

O build experimental sem Node (`npm run build -- --native`) ainda não roda
PostCSS nem Tailwind: só CSS puro. Com o `npm run build` normal, tudo acima
funciona.

## Imagens e outros arquivos

Importe a imagem pelo código e use `<Image>`: ela sai no tamanho da tela, em
AVIF ou WebP, com as dimensões reservadas (veja [Imagens](imagens)):

```tsx app/_components/logo.tsx
import { Image } from "@oxact/client/image";
import logo from "./logo.png";

export function Logo() {
  return <Image src={logo} alt="Meu app" width={120} />;
}
```

O import devolve `{ src, width, height, blurDataURL }`, e `<img src={logo}>`
continua funcionando. No build, o arquivo vai para `/assets/` com um hash no
nome (`/assets/logo-CtCvocgF.png`). Outros arquivos pequenos (até 4 KB, o padrão
do Vite) viram uma URL `data:` dentro do próprio JS ou HTML; `url(./fundo.png)`
dentro de um CSS segue a mesma regra. Fontes têm uma página própria:
[Fontes](fontes).

## A pasta `public`

Arquivos em `public/`, na raiz do app, são copiados como estão para o build e
servidos na raiz da URL: `public/robots.txt` responde em `/robots.txt`.

```text
meu-app/
├── app/
└── public/
    ├── robots.txt      # /robots.txt
    └── favicon.ico     # /favicon.ico
```

Em `npm run dev`, os arquivos são lidos do disco a cada requisição, e a
página recarrega quando um deles muda. Para `robots.txt`, `sitemap.xml` e o
manifesto gerados por código, veja [metadata](metadata#sitemap-robots-e-manifest).

Use `public/` para arquivos que precisam de um nome fixo, como `robots.txt`,
`favicon.ico` e arquivos de verificação de domínio.

## CSS no SSR

O servidor coloca no `<head>` o CSS que a rota usa (inline num `<style>`
se tudo couber em 14 KB em brotli, senão um `<link rel="stylesheet">` por
arquivo; veja [Só o necessário](so-o-necessario)): o do layout raiz, o dos layouts e arquivos especiais do caminho, o da
página e o dos componentes que eles importam.

| Modo | De onde vem a lista | URL do CSS |
|---|---|---|
| `npm run dev` | Grafo de módulos do Vite, consultado a cada requisição | Servida pelo Vite, com HMR |
| Produção | Manifest do build do cliente, calculado uma vez por rota | `/assets/<nome>-<hash>.css` |

Em produção, o mesmo cálculo gera `<link rel="modulepreload">` para os módulos
JS da rota. Numa página sem interação (detectada no build, ou com
`hydrate = false`), o CSS continua e todo o JS sai.

## Compressão e cache dos arquivos

No `npm run build`, cada arquivo do cliente (`dist/client`) ganha versões
pré-comprimidas, `.br` (brotli, qualidade máxima) e `.gz` (gzip). Elas só são
guardadas quando o arquivo tem pelo menos 1 KB, é de um tipo que comprime
(texto, JS, CSS, JSON, SVG, XML, WASM, TTF) e a versão comprimida fica pelo
menos 10% menor. Imagens como PNG, JPEG e WebP e fontes WOFF2 já vêm comprimidas
e são servidas como estão.

Na resposta, o Rust escolhe a versão pelo `Accept-Encoding` do navegador:
brotli primeiro, depois gzip, senão o original. A compressão não acontece na
hora da requisição.

O `Cache-Control` depende do caminho:

| Arquivo | `Cache-Control` | Por quê |
|---|---|---|
| `/assets/*` | `public, max-age=31536000, immutable` | O nome tem hash: se o conteúdo muda, a URL muda. |
| Outros (os de `public/`) | `public, max-age=3600` | O nome é fixo: o navegador confere de novo depois de uma hora. |

Os arquivos de `dist/client` são carregados na memória quando o servidor sobe.
No executável gerado com `--binary`, eles vão embutidos no próprio arquivo, com
as versões comprimidas. Por isso, evite colocar arquivos grandes, como vídeos,
em `public/`: sirva-os de um armazenamento externo.
