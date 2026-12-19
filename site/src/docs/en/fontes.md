---
titulo: Fonts
descricao: googleFont and localFont: fonts served from your own domain, only the subsets you ask for, a fallback with adjusted metrics (zero CLS) and preload only on the routes that use them.
---

On this page you load a font from Google or from the project without the
browser ever calling `fonts.googleapis.com`, and without the text jumping when
the font arrives.

## From Google

```ts app/fonts.ts
import { googleFont } from "@oxact/client/font";

export const inter = googleFont("Inter", {
  weights: [400, 700], // or "variable" (the default) for the variable font
  subsets: ["latin"],
  display: "swap",
  variable: "--font-inter",
});
```

```tsx app/layout.tsx
import { inter } from "./fonts";

export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="en" className={inter.variable}>
      <body className={inter.className}>{children}</body>
    </html>
  );
}
```

At build time the plugin downloads the CSS and the `woff2` files from Google,
stores them in `node_modules/.cache/oxact/fonts` and replaces the call with
an object:

| Field | What it is |
|---|---|
| `className` | Class with the `font-family` (and the weight and style, when there is only one). |
| `style` | `{ fontFamily, fontWeight?, fontStyle? }` for inline use. |
| `variable` | Class that defines the CSS variable named in `variable` (e.g. `--font-inter`). |

The files are served from your own domain, with a hash in the name and an
immutable cache. Google is never called at runtime.

:::aviso No internet at build time
Google is only contacted at build time. Without a network, whatever is already
in the cache is used. If there is nothing, the build stops with an error that
suggests `localFont` with the file in the project.
:::

## From the project

```ts app/fonts.ts
import { localFont } from "@oxact/client/font";

export const heading = localFont({
  src: "./_fonts/Heading.woff2",
  family: "Heading",
  variable: "--font-heading",
});

// Several weights and styles:
export const body = localFont({
  src: [
    { path: "./_fonts/Body-Regular.woff2", weight: "400" },
    { path: "./_fonts/Body-Bold.woff2", weight: "700" },
    { path: "./_fonts/Body-Italic.woff2", weight: "400", style: "italic" },
  ],
});
```

Accepts `woff2`, `woff`, `ttf` and `otf`. The path is relative to the calling file.

## What the generated CSS does

- **Only the subsets you ask for**: each subset becomes an `@font-face` with its
  `unicode-range`. The browser downloads only what the page uses.
- **`font-display: swap`** by default: text shows right away, in the fallback.
- **A fallback with adjusted metrics**: an `@font-face` over Arial (or Times New
  Roman) with `size-adjust`, `ascent-override`, `descent-override` and
  `line-gap-override` computed from the font itself. When the font arrives, the
  text does not change size or wrap: zero CLS.

What comes out for the test font in `examples/hello` (`/midia`):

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

The Arial metrics are the same ones capsize and Next use. The font's average
width comes from its letter widths weighted by their frequency in common text.

## Preload only where the font is used

The font CSS goes into the CSS of whoever imported it. If the root layout
imports it, every route preloads it; if only one page imports it, only that page
does. The preload goes into `<head>` and into the response `Link` header.

`preload: false` turns off the preload for a font (e.g. a rarely used weight).

## Options

| Option | Default | |
|---|---|---|
| `weights` | `"variable"` | `googleFont` only. |
| `styles` | `["normal"]` | `googleFont` only. |
| `subsets` | `["latin"]` | `googleFont` only. |
| `display` | `"swap"` | |
| `variable` | — | CSS variable name, starting with `--`. |
| `fallback` | `[]` | Families after the adjusted fallback. |
| `adjustFontFallback` | `"Arial"` | `"Times New Roman"` for serif fonts, `false` turns it off. |
| `preload` | `true` | |

The options must be literals: the build reads them without running the code.
