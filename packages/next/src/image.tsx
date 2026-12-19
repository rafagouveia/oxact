// `next/image` sobre o `<Image>` do oxact (otimizador em Rust).
//
// Traduz o que mudou de nome ou não existe no nativo: `preload` (Next 16) é o
// `priority`; `loader` gera o `src` e desliga o otimizador; `onLoadingComplete`
// vira `onLoad`; os `layout` e `objectFit` do `next/legacy/image` viram
// `fill`/`style`.

import {
  getImageProps as nativeGetImageProps,
  Image as NativeImage,
  type ImageProps as NativeImageProps,
  type StaticImageData,
} from "@oxact/client/image";
import type { CSSProperties, SyntheticEvent } from "react";

export type { StaticImageData };

export type ImageLoader = (props: { src: string; width: number; quality?: number }) => string;

export interface ImageProps extends Omit<NativeImageProps, "src"> {
  src: string | StaticImageData | { default: StaticImageData };
  /** Next 16: o mesmo que `priority`. */
  preload?: boolean;
  loader?: ImageLoader;
  /** Descontinuado no Next: use `onLoad`. */
  onLoadingComplete?: (img: HTMLImageElement) => void;
  /** `next/legacy/image`. */
  layout?: "fill" | "fixed" | "intrinsic" | "responsive";
  lazyBoundary?: string;
  lazyRoot?: unknown;
  overrideSrc?: string;
}

function toNative(props: ImageProps): NativeImageProps {
  const {
    src: rawSrc,
    preload,
    priority,
    loader,
    onLoadingComplete,
    onLoad,
    layout,
    lazyBoundary: _lazyBoundary,
    lazyRoot: _lazyRoot,
    overrideSrc: _overrideSrc,
    style,
    sizes,
    fill,
    unoptimized,
    ...rest
  } = props;
  // `import foto from "./foto.png?url"` em alguns bundlers vem como `{ default }`.
  const src =
    typeof rawSrc === "object" && rawSrc !== null && "default" in rawSrc ? rawSrc.default : (rawSrc as NativeImageProps["src"]);
  const out: NativeImageProps = {
    ...rest,
    src,
    priority: priority ?? preload,
    fill: fill ?? layout === "fill",
    sizes: sizes ?? (layout === "responsive" ? "100vw" : undefined),
    unoptimized,
    style: layout === "responsive" ? ({ width: "100%", height: "auto", ...style } as CSSProperties) : style,
  };
  if (onLoadingComplete || onLoad) {
    out.onLoad = (event: SyntheticEvent<HTMLImageElement>) => {
      onLoad?.(event);
      onLoadingComplete?.(event.currentTarget);
    };
  }
  if (loader) {
    const base = typeof src === "string" ? src : src.src;
    const width = Number(rest.width ?? (typeof src === "object" ? src.width : undefined) ?? 1920);
    out.src = typeof src === "object" ? { ...src, src: loader({ src: base, width, quality: rest.quality }) } : loader({ src: base, width, quality: rest.quality });
    out.unoptimized = true;
  }
  return out;
}

export default function Image(props: ImageProps) {
  return <NativeImage {...toNative(props)} />;
}

/** Props do `<img>` (e do preload) sem renderizar, como no Next. */
export function getImageProps(props: ImageProps) {
  return nativeGetImageProps(toNative(props));
}
