---
titulo: Imagens
descricao: O componente <Image> e o otimizador em Rust: AVIF ou WebP pelo Accept, srcset, lazy, priority, placeholder borrado e variantes geradas no build.
---

Nesta página você troca `<img>` por `<Image>` e entende o que acontece no build
e em cada requisição. O resultado: o navegador baixa a imagem no tamanho da
tela, em AVIF ou WebP, sem layout shift, e a imagem do LCP começa a carregar
antes do resto.

## O componente `<Image>`

```tsx app/page.tsx
import { Image } from "@oxact/client/image";
import capa from "./capa.jpg";

export default function Home() {
  return (
    <main>
      <Image src={capa} alt="Equipe no escritório" priority placeholder="blur" />
      <Image src="/fotos/mar.jpg" alt="Mar" width={400} height={250} />
    </main>
  );
}
```

O que sai no HTML:

- `srcset` com as larguras certas e `sizes` (quando você passa `sizes`);
- `width` e `height`, que reservam o espaço antes da imagem chegar (zero CLS);
- `loading="lazy"` e `decoding="async"` por padrão;
- as URLs apontam para `/_oxact/image?url=…&w=…&q=…`, o otimizador em Rust.

| Prop | O que faz |
|---|---|
| `src` | Import estático, caminho de `public/` ou URL externa (de `remotePatterns`). |
| `alt` | Obrigatório. |
| `width`, `height` | Obrigatórios, salvo com `fill` ou import estático (aí saem do arquivo). Com um dos dois, o outro sai da proporção. |
| `sizes` | Como no `<img>`. Com ele o srcset vai por largura (`640w`, `1080w`…); sem ele, por densidade (`1x`, `2x`). |
| `priority` | A imagem do LCP: `fetchpriority="high"`, sem lazy, preload no `<head>` e no header `Link` da resposta. |
| `placeholder` | `"blur"` usa a miniatura gerada no build (imports estáticos) ou `blurDataURL`. |
| `fill` | Ocupa o pai (que precisa de `position: relative`), com `object-fit: cover` por padrão. |
| `quality` | Uma das qualidades permitidas (padrão 75). |
| `unoptimized` | Usa o `src` como está. SVG e `data:` já vão assim. |

`getImageProps(props)` devolve os mesmos atributos sem renderizar, para montar
um `<picture>` com fontes diferentes por tela.

## Import estático

`import capa from "./capa.jpg"` devolve `{ src, width, height, blurDataURL }`.
O plugin lê as dimensões do arquivo (com a orientação do EXIF) e gera a
miniatura borrada, um PNG de até 8 px em base64 (uns 200 bytes), que aparece
enquanto a imagem carrega.

:::nota Código antigo continua funcionando
O objeto vira o `src` quando usado como texto, então `<img src={capa}>`
continua funcionando. Com TypeScript, `vite/client` ainda tipa o import como
`string`: passar para `<Image src>` funciona, ler `capa.width` pede um cast.
:::

## O otimizador: `/_oxact/image`

Para cada pedido, o Rust:

1. confere `w` e `q` numa allowlist (sem tamanhos arbitrários);
2. procura no cache em memória e nas variantes geradas no build;
3. se não houver, decodifica (JPEG, PNG, WebP, GIF estático), reduz e codifica
   num pool de threads próprio, fora do isolate e do HTTP;
4. escolhe o formato pelo `Accept`: AVIF, senão WebP, senão o original.

A resposta tem `ETag`, `Vary: Accept` e, para arquivos com hash
(`/assets/…`), `Cache-Control: immutable`. O header `x-oxact-image` diz de
onde veio: `BUILD`, `HIT`, `MISS`, `DISK` ou `PASS` (servida como está).

### Variantes no build

O `npm run build` gera antes as variantes das imagens usadas com `<Image>`:
os imports estáticos e os arquivos de `public/` passados como texto
(`<Image src="/fotos/mar.jpg">`). São as larguras permitidas até a largura
original, em AVIF e WebP. Elas vão para `dist/` e para o executável único: em
produção, essas imagens não custam CPU. O formato original (para o ~1% de
navegadores sem AVIF nem WebP) sai sob demanda, com cache.

```bash
$ oxact build
  imagens                 197.6 KB → 4.7 KB em AVIF (2 imagens, 44 variantes, 0 do cache, 2435 ms)
```

O AVIF em Rust puro é lento. Por isso as variantes saem em paralelo e ficam num
cache em `node_modules/.cache/oxact/images`, pelo hash do arquivo: o segundo
build não recodifica nada.

### Proteções

- **Bomba de descompressão**: o cabeçalho é lido antes de alocar pixels. Acima
  de 50 milhões de pixels, a resposta é 413.
- **Tamanho de entrada**: até 25 MB.
- **Fila e tempo**: a fila tem limite (503 quando enche) e cada imagem tem 30 s.
- **SVG nunca é decodificado nem rasterizado**: vai como está, com
  `Content-Security-Policy: sandbox`. AVIF de entrada e animações também vão
  como estão.
- **URL local com query string** é recusada.

## Imagens externas

Uma URL externa só passa se casar com `remotePatterns` **e** o host estiver na
allowlist de rede do servidor (`--allow-net`, a mesma do `fetch`). Hosts que
resolvem para IP local ou privado são recusados, inclusive depois de um
redirect (no máximo 3).

```ts vite.config.ts
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    react(),
    oxact({
      images: {
        remotePatterns: [{ hostname: "cdn.exemplo.com", pathname: "/fotos/**" }],
        // sizes, formats e qualities também podem mudar aqui.
      },
    }),
  ],
});
```

```bash
$ env OXACT_ALLOW_NET=cdn.exemplo.com oxact start
```

O cache de uma imagem externa dura o `max-age` da origem, no mínimo 4 horas.

:::nota oxact.config.ts
O mesmo objeto vai no campo `images` do `oxact.config.ts` (o lugar
recomendado). Se os dois existirem, `oxact({ images })` vence campo a
campo. Veja [a precedência](configuracao#precedencia-das-opcoes-de-assets).
:::

## Avisos no build

O build avisa quando:

- uma imagem acima de 200 KB vai sem `<Image>` (de `public/` ou de um CSS);
- um `<img>` não tem `width` e `height`.

## Configuração

| Opção (`oxact({ images })`) | Padrão |
|---|---|
| `sizes` | `[32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840]` |
| `formats` | `["avif", "webp"]` |
| `qualities` | `[75]` |
| `remotePatterns` | `[]` |
| `warnAbove` | `204800` (bytes) |
| `maxPixels`, `maxInputBytes` | `50000000`, `26214400` |
| `minimumCacheTTL` | `14400` (s) |

Variáveis do servidor: `OXACT_IMAGE_CACHE_DIR` liga um cache em disco das
variantes geradas em runtime.
