"use client";

// Server Components (ADR-0014): o que é interativo no `@oxact/client` vai
// ao navegador como Client Component. Num Server Component, `import { Link }
// from "@oxact/client"` chega aqui (condição `react-server`) e vira uma
// referência de cliente; hooks só funcionam dentro de Client Components.

import { clearPlaceholder, type ImageAttributes } from "@oxact/router/image";

export {
  Link,
  useLocale,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSession,
  useNonce,
} from "@oxact/router";
export { Script } from "@oxact/router/script";
export { Form } from "@oxact/router/form";
export { reportWebVitals, useReportWebVitals } from "./web-vitals.ts";

/** `<img>` com placeholder borrado: o placeholder sai quando a imagem carrega. */
export function ImageWithPlaceholder(props: ImageAttributes) {
  // biome-ignore lint/a11y/useAltText: `alt` vem nas props (obrigatório no <Image>)
  return <img {...props} ref={clearPlaceholder} />;
}
