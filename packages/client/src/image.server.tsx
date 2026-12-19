// `<Image>` em Server Components (ADR-0014): o mesmo `<img>` com srcset e
// dimensões, sem JS. O preload da imagem `priority` vai como dica do Flight
// (o React a leva para o `<head>`). Só o placeholder borrado precisa de JS
// (tirá-lo quando a imagem carrega): aí a imagem vira um Client Component.

import { getImageProps, type ImageProps } from "@oxact/router/image";
import { preload } from "react-dom";
import { ImageWithPlaceholder } from "./rsc-client.tsx";

export { getImageProps, imageUrl } from "@oxact/router/image";
export type { ImageProps, StaticImageData } from "@oxact/router/image";

export function Image(props: ImageProps) {
  const { props: attributes, preload: hint } = getImageProps(props);
  if (hint) {
    preload(attributes.src, {
      as: "image",
      fetchPriority: "high",
      imageSrcSet: hint.srcSet,
      imageSizes: hint.sizes,
    });
  }
  if (attributes.style?.backgroundImage !== undefined) return <ImageWithPlaceholder {...attributes} />;
  // biome-ignore lint/a11y/useAltText: `alt` é obrigatório nas props
  return <img {...attributes} />;
}
