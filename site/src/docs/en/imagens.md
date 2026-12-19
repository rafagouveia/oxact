---
titulo: Images
descricao: The <Image> component and the Rust optimizer: AVIF or WebP by Accept, srcset, lazy loading, priority, blur placeholder and variants generated at build time.
---

On this page you swap `<img>` for `<Image>` and see what happens at build time
and on each request. The result: the browser downloads the image at the size of
the screen, in AVIF or WebP, with no layout shift, and the LCP image starts
loading before everything else.

## The `<Image>` component

```tsx app/page.tsx
import { Image } from "@oxact/client/image";
import cover from "./cover.jpg";

export default function Home() {
  return (
    <main>
      <Image src={cover} alt="The team at the office" priority placeholder="blur" />
      <Image src="/photos/sea.jpg" alt="Sea" width={400} height={250} />
    </main>
  );
}
```

What ends up in the HTML:

- `srcset` with the right widths, and `sizes` (when you pass `sizes`);
- `width` and `height`, which reserve the space before the image arrives (zero CLS);
- `loading="lazy"` and `decoding="async"` by default;
- the URLs point to `/_oxact/image?url=…&w=…&q=…`, the Rust optimizer.

| Prop | What it does |
|---|---|
| `src` | Static import, a path in `public/` or an external URL (from `remotePatterns`). |
| `alt` | Required. |
| `width`, `height` | Required, except with `fill` or a static import (then they come from the file). Pass one and the other follows the aspect ratio. |
| `sizes` | As in `<img>`. With it the srcset uses widths (`640w`, `1080w`…); without it, densities (`1x`, `2x`). |
| `priority` | The LCP image: `fetchpriority="high"`, no lazy loading, preload in `<head>` and in the response `Link` header. |
| `placeholder` | `"blur"` uses the thumbnail generated at build time (static imports) or `blurDataURL`. |
| `fill` | Fills the parent (which needs `position: relative`), with `object-fit: cover` by default. |
| `quality` | One of the allowed qualities (default 75). |
| `unoptimized` | Uses `src` as is. SVG and `data:` already do. |

`getImageProps(props)` returns the same attributes without rendering, to build
a `<picture>` with different sources per screen.

## Static import

`import cover from "./cover.jpg"` returns `{ src, width, height, blurDataURL }`.
The plugin reads the dimensions from the file (with the EXIF orientation) and
generates the blurred thumbnail, a PNG of at most 8 px in base64 (about 200
bytes), shown while the image loads.

:::nota Old code keeps working
The object turns into `src` when used as a string, so `<img src={cover}>` keeps
working. In TypeScript, `vite/client` still types the import as `string`:
passing it to `<Image src>` works, reading `cover.width` needs a cast.
:::

## The optimizer: `/_oxact/image`

For each request, Rust:

1. checks `w` and `q` against an allowlist (no arbitrary sizes);
2. looks in the memory cache and in the variants generated at build time;
3. if there is none, decodes (JPEG, PNG, WebP, static GIF), resizes and encodes
   on its own thread pool, off the isolate and the HTTP threads;
4. picks the format from `Accept`: AVIF, else WebP, else the original format.

The response has an `ETag`, `Vary: Accept` and, for hashed files
(`/assets/…`), `Cache-Control: immutable`. The `x-oxact-image` header says
where it came from: `BUILD`, `HIT`, `MISS`, `DISK` or `PASS` (served as is).

### Variants at build time

`npm run build` generates ahead of time the variants of images used with
`<Image>`: static imports and `public/` files passed as a string
(`<Image src="/photos/sea.jpg">`). They are the allowed widths up to the
original width, in AVIF and WebP. They go into `dist/` and into the single
executable: in production these images cost no CPU. The original format (for
the ~1% of browsers without AVIF or WebP) is made on demand and cached.

```bash
$ oxact build
  imagens                 197.6 KB → 4.7 KB em AVIF (2 imagens, 44 variantes, 0 do cache, 2435 ms)
```

Pure-Rust AVIF is slow. So variants are encoded in parallel and kept in a cache
at `node_modules/.cache/oxact/images`, keyed by the file hash: the second
build re-encodes nothing.

### Protections

- **Decompression bombs**: the header is read before any pixel is allocated.
  Above 50 million pixels the response is 413.
- **Input size**: up to 25 MB.
- **Queue and time**: the queue is bounded (503 when full) and each image gets 30 s.
- **SVG is never decoded or rasterized**: it is served as is, with
  `Content-Security-Policy: sandbox`. AVIF input and animations are also
  served as is.
- **A local URL with a query string** is rejected.

## External images

An external URL only goes through if it matches `remotePatterns` **and** its
host is in the server network allowlist (`--allow-net`, the same one `fetch`
uses). Hosts that resolve to a local or private IP are rejected, including
after a redirect (at most 3).

```ts vite.config.ts
import { oxact } from "@oxact/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    react(),
    oxact({
      images: {
        remotePatterns: [{ hostname: "cdn.example.com", pathname: "/photos/**" }],
        // sizes, formats and qualities can change here too.
      },
    }),
  ],
});
```

```bash
$ env OXACT_ALLOW_NET=cdn.example.com oxact start
```

An external image stays cached for the origin `max-age`, at least 4 hours.

:::nota oxact.config.ts
The same object goes in the `images` field of `oxact.config.ts` (the
recommended place). When both exist, `oxact({ images })` wins field by
field. See [the precedence](configuracao#asset-option-precedence).
:::

## Build warnings

The build warns when:

- an image above 200 KB is served without `<Image>` (from `public/` or a CSS file);
- an `<img>` has no `width` and `height`.

## Configuration

| Option (`oxact({ images })`) | Default |
|---|---|
| `sizes` | `[32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840]` |
| `formats` | `["avif", "webp"]` |
| `qualities` | `[75]` |
| `remotePatterns` | `[]` |
| `warnAbove` | `204800` (bytes) |
| `maxPixels`, `maxInputBytes` | `50000000`, `26214400` |
| `minimumCacheTTL` | `14400` (s) |

Server variable: `OXACT_IMAGE_CACHE_DIR` turns on a disk cache for the
variants generated at runtime.
