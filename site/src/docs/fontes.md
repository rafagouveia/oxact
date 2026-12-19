---
titulo: Fontes
descricao: googleFont e localFont: fontes do próprio domínio, só os subsets pedidos, fallback com métricas ajustadas (zero CLS) e preload só nas rotas que usam.
---

Nesta página você carrega uma fonte do Google ou do projeto sem pedir nada a
`fonts.googleapis.com` no navegador, e sem o texto pular quando a fonte chega.

## Do Google

```ts app/fontes.ts
import { googleFont } from "@oxact/client/font";

export const inter = googleFont("Inter", {
  weights: [400, 700], // ou "variable" (padrão) na fonte variável
  subsets: ["latin"],
  display: "swap",
  variable: "--font-inter",
});
```

```tsx app/layout.tsx
import { inter } from "./fontes";

export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="pt-BR" className={inter.variable}>
      <body className={inter.className}>{children}</body>
    </html>
  );
}
```

No build, o plugin baixa o CSS e os arquivos `woff2` do Google, guarda em
`node_modules/.cache/oxact/fonts` e troca a chamada por um objeto:

| Campo | O que é |
|---|---|
| `className` | Classe com o `font-family` (e o peso e o estilo, se forem únicos). |
| `style` | `{ fontFamily, fontWeight?, fontStyle? }` para usar inline. |
| `variable` | Classe que define a variável CSS de `variable` (ex.: `--font-inter`). |

Os arquivos saem do próprio domínio, com hash no nome e cache imutável.
Nenhuma requisição ao Google acontece em runtime.

:::aviso Sem internet no build
O Google só é consultado no build. Sem rede, vale o que já estiver no cache. Se
não houver, o build para com um erro que sugere `localFont`, com o arquivo no
projeto.
:::

## Do projeto

```ts app/fontes.ts
import { localFont } from "@oxact/client/font";

export const titulo = localFont({
  src: "./_fontes/Titulo.woff2",
  family: "Título",
  variable: "--font-titulo",
});

// Vários pesos e estilos:
export const texto = localFont({
  src: [
    { path: "./_fontes/Texto-Regular.woff2", weight: "400" },
    { path: "./_fontes/Texto-Bold.woff2", weight: "700" },
    { path: "./_fontes/Texto-Italic.woff2", weight: "400", style: "italic" },
  ],
});
```

Aceita `woff2`, `woff`, `ttf` e `otf`. O caminho é relativo ao arquivo que chama.

## O que o CSS gerado faz

- **Só os subsets pedidos**: cada subset vira um `@font-face` com o
  `unicode-range` dele. O navegador baixa só o que a página usa.
- **`font-display: swap`** por padrão: o texto aparece na hora, na fallback.
- **Fallback com métricas ajustadas**: um `@font-face` sobre a Arial (ou Times
  New Roman) com `size-adjust`, `ascent-override`, `descent-override` e
  `line-gap-override` calculados da própria fonte. Quando a fonte chega, o texto
  não muda de tamanho nem de linha: zero CLS.

O que sai para a fonte de teste do `examples/hello` (`/midia`):

```css
@font-face {
  font-family: '__RR_Teste_Fallback_1a81fd';
  src: local("Arial");
  ascent-override: 77.79%;
  descent-override: 21.61%;
  line-gap-override: 4.32%;
  size-adjust: 115.70%;
}
```

As métricas da Arial são as mesmas que o capsize e o Next usam. A largura média
da fonte sai das larguras das letras ponderadas pela frequência num texto comum.

## Preload só onde a fonte é usada

O CSS da fonte entra no CSS de quem a importou. Se o layout raiz importa, todas
as rotas fazem preload dela; se só uma página importa, só essa página faz. O
preload sai no `<head>` e no header `Link` da resposta.

`preload: false` tira o preload de uma fonte (ex.: um peso raro).

## Opções

| Opção | Padrão | |
|---|---|---|
| `weights` | `"variable"` | Só `googleFont`. |
| `styles` | `["normal"]` | Só `googleFont`. |
| `subsets` | `["latin"]` | Só `googleFont`. |
| `display` | `"swap"` | |
| `variable` | — | Nome da variável CSS, começando com `--`. |
| `fallback` | `[]` | Famílias depois da fallback ajustada. |
| `adjustFontFallback` | `"Arial"` | `"Times New Roman"` para serifadas, `false` desliga. |
| `preload` | `true` | |

As opções precisam ser literais: o build as lê sem executar o código.
