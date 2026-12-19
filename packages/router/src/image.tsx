// <Image>: `<img>` com srcset, tamanho reservado (zero CLS), lazy por padrão,
// `priority` para o LCP e placeholder borrado. As URLs apontam para o
// otimizador em Rust (`/_oxact/image`), que devolve AVIF ou WebP conforme
// o `Accept` do navegador.

import type { CSSProperties, ImgHTMLAttributes } from "react";
import { preload } from "react-dom";
import { useRenderAssets } from "./render-context.ts";

/** O que `import foto from "./foto.jpg"` devolve (gerado pelo plugin). */
export interface StaticImageData {
  src: string;
  width: number;
  height: number;
  /** Placeholder borrado (PNG de até 8 px), gerado no build. */
  blurDataURL?: string;
  blurWidth?: number;
  blurHeight?: number;
}

/** Configuração do otimizador, injetada pelo plugin (`oxact({ images })`). */
export interface ImageRuntimeConfig {
  sizes: number[];
  qualities: number[];
  path: string;
  /** Sem otimizador (ex.: hospedagem estática): usa o `src` como está. */
  unoptimized?: boolean;
}

declare global {
  // eslint-disable-next-line no-var
  var __OXACT_IMAGES__: Partial<ImageRuntimeConfig> | undefined;
}

const DEFAULT_SIZES = [32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840];

function imageConfig(): ImageRuntimeConfig {
  const custom = globalThis.__OXACT_IMAGES__ ?? {};
  return {
    sizes: custom.sizes?.length ? [...custom.sizes].sort((a, b) => a - b) : DEFAULT_SIZES,
    qualities: custom.qualities?.length ? custom.qualities : [75],
    path: custom.path ?? "/_oxact/image",
    unoptimized: custom.unoptimized ?? false,
  };
}

type Placeholder = "blur" | "empty" | `data:image/${string}`;

export interface ImageProps
  extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "srcSet" | "width" | "height" | "loading" | "placeholder"> {
  /** Caminho de `public/`, URL externa (de `remotePatterns`) ou um import estático. */
  src: string | StaticImageData;
  alt: string;
  /** Largura de exibição em px. Obrigatória, salvo com `fill` ou import estático. */
  width?: number | `${number}`;
  height?: number | `${number}`;
  /** Como no `<img sizes>`: com ele o srcset vai por largura (`640w`), sem ele por densidade (`1x`, `2x`). */
  sizes?: string;
  /** Qualidade (uma das permitidas na config; padrão 75). */
  quality?: number;
  /** Imagem do LCP: `fetchpriority="high"`, sem lazy e com preload no `<head>` e no header `Link`. */
  priority?: boolean;
  loading?: "lazy" | "eager";
  placeholder?: Placeholder;
  blurDataURL?: string;
  /** Ocupa o pai inteiro (que precisa de `position: relative`). */
  fill?: boolean;
  objectFit?: CSSProperties["objectFit"];
  objectPosition?: CSSProperties["objectPosition"];
  /** Usa o `src` sem passar pelo otimizador. SVG e `data:` já vão assim. */
  unoptimized?: boolean;
}

function isStatic(src: ImageProps["src"]): src is StaticImageData {
  return typeof src === "object" && src !== null && "src" in src;
}

function toNumber(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : undefined;
}

/** Mesmo algoritmo do `next/image`: quais larguras entram no srcset. */
export function imageWidths(
  config: Pick<ImageRuntimeConfig, "sizes">,
  width: number | undefined,
  sizes: string | undefined,
): { widths: number[]; kind: "w" | "x" } {
  const all = config.sizes;
  const device = all.filter((w) => w >= 640);
  const smallestDevice = device[0] ?? all[0];
  if (sizes) {
    const percents = [...sizes.matchAll(/(^|\s)(1?\d?\d)vw/g)].map((m) => Number.parseInt(m[2], 10));
    if (percents.length) {
      const ratio = Math.min(...percents) * 0.01;
      return { widths: all.filter((w) => w >= smallestDevice * ratio), kind: "w" };
    }
    return { widths: all, kind: "w" };
  }
  if (width === undefined) return { widths: device.length ? device : all, kind: "w" };
  const snap = (w: number) => all.find((size) => size >= w) ?? all[all.length - 1];
  return { widths: [...new Set([snap(width), snap(width * 2)])], kind: "x" };
}

export function imageUrl(src: string, width: number, quality: number, config = imageConfig()): string {
  return `${config.path}?url=${encodeURIComponent(src)}&w=${width}&q=${quality}`;
}

function nearestQuality(qualities: number[], wanted: number | undefined): number {
  const target = wanted ?? 75;
  return qualities.reduce((best, q) => (Math.abs(q - target) < Math.abs(best - target) ? q : best), qualities[0]);
}

function skipOptimizer(src: string): boolean {
  return /^(data|blob):/i.test(src) || /\.svg(?:$|[?#])/i.test(src);
}

/** Placeholder borrado: o PNG minúsculo dentro de um SVG com desfoque. */
function blurBackground(blurDataURL: string, width?: number, height?: number, fit?: string): string {
  const box = width && height ? `viewBox='0 0 ${width} ${height}'` : "";
  const ratio = box ? "none" : fit === "contain" ? "xMidYMid" : fit === "cover" ? "xMidYMid slice" : "none";
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' ${box}><filter id='b' color-interpolation-filters='sRGB'>` +
    "<feGaussianBlur stdDeviation='20'/><feColorMatrix values='1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 100 -1' result='s'/>" +
    "<feFlood x='0' y='0' width='100%' height='100%'/><feComposite operator='out' in='s'/>" +
    "<feComposite in2='SourceGraphic'/><feGaussianBlur stdDeviation='20'/></filter>" +
    `<image width='100%' height='100%' x='0' y='0' preserveAspectRatio='${ratio}' style='filter: url(%23b);' href='${blurDataURL}'/></svg>`;
  return `url("data:image/svg+xml;charset=utf-8,${svg.replace(/"/g, "'").replace(/</g, "%3C").replace(/>/g, "%3E").replace(/#/g, "%23")}")`;
}

export interface ImageAttributes extends ImgHTMLAttributes<HTMLImageElement> {
  src: string;
}

/**
 * Atributos do `<img>` sem renderizar (para `<picture>` ou CSS). O componente
 * `<Image>` usa esta função.
 */
export function getImageProps(props: ImageProps): { props: ImageAttributes; preload?: { srcSet?: string; sizes?: string } } {
  const {
    src: source,
    alt,
    width: rawWidth,
    height: rawHeight,
    sizes: rawSizes,
    quality,
    priority = false,
    loading,
    placeholder = "empty",
    blurDataURL: rawBlur,
    fill = false,
    objectFit,
    objectPosition,
    unoptimized: forceUnoptimized = false,
    style,
    decoding,
    ...rest
  } = props;
  const config = imageConfig();
  const staticData = isStatic(source) ? source : undefined;
  const src: string = isStatic(source) ? source.src : source;
  let width = toNumber(rawWidth);
  let height = toNumber(rawHeight);
  if (staticData && !fill) {
    // Só um dos dois: o outro sai da proporção da imagem.
    if (width === undefined && height === undefined) {
      width = staticData.width;
      height = staticData.height;
    } else if (width === undefined && height !== undefined) {
      width = Math.round((height * staticData.width) / staticData.height);
    } else if (height === undefined && width !== undefined) {
      height = Math.round((width * staticData.height) / staticData.width);
    }
  }
  if (!fill && (width === undefined || height === undefined)) {
    throw new Error(
      `<Image src="${src}">: informe width e height (reserva o espaço e evita layout shift), use fill ou um import estático`,
    );
  }
  const sizes = rawSizes ?? (fill ? "100vw" : undefined);
  const unoptimized = forceUnoptimized || config.unoptimized === true || skipOptimizer(src);
  const blurDataURL = rawBlur ?? staticData?.blurDataURL;
  const placeholderUrl = placeholder === "blur" ? blurDataURL : placeholder.startsWith("data:") ? placeholder : undefined;

  const fit = objectFit ?? (fill ? "cover" : undefined);
  const imgStyle: CSSProperties = {
    ...(fill ? { position: "absolute", inset: 0, width: "100%", height: "100%" } : null),
    ...(fit ? { objectFit: fit } : null),
    ...(objectPosition ? { objectPosition } : null),
    ...(placeholderUrl
      ? {
          backgroundImage:
            placeholder === "blur"
              ? blurBackground(
                  placeholderUrl,
                  staticData?.blurWidth ? staticData.blurWidth * 40 : width,
                  staticData?.blurHeight ? staticData.blurHeight * 40 : height,
                  fit,
                )
              : `url("${placeholderUrl}")`,
          backgroundSize: fit === "contain" ? "contain" : "cover",
          backgroundPosition: typeof objectPosition === "string" ? objectPosition : "50% 50%",
          backgroundRepeat: "no-repeat",
        }
      : null),
    ...style,
  };

  let srcSet: string | undefined;
  let finalSrc = src;
  if (!unoptimized) {
    const q = nearestQuality(config.qualities, quality);
    let { widths, kind } = imageWidths(config, width, sizes);
    if (staticData?.width) {
      // Largura original conhecida: acima dela o otimizador devolveria a mesma
      // imagem com outra URL. Fica a primeira largura que cobre a original.
      const cover = widths.find((w) => w >= staticData.width);
      const below = widths.filter((w) => w < staticData.width);
      widths = cover === undefined ? below : [...below, cover];
      if (kind === "x" && widths.length === 0) widths = [config.sizes[0]];
    }
    srcSet = widths.map((w, i) => `${imageUrl(src, w, q, config)} ${kind === "w" ? `${w}w` : `${i + 1}x`}`).join(", ");
    finalSrc = imageUrl(src, widths[widths.length - 1], q, config);
  }

  const attributes: ImageAttributes = {
    ...rest,
    alt,
    width: fill ? undefined : width,
    height: fill ? undefined : height,
    decoding: decoding ?? "async",
    loading: priority ? "eager" : (loading ?? "lazy"),
    fetchPriority: priority ? "high" : rest.fetchPriority,
    sizes: srcSet ? sizes : undefined,
    srcSet,
    src: finalSrc,
    style: Object.keys(imgStyle).length ? imgStyle : undefined,
  };
  return { props: attributes, preload: priority ? { srcSet, sizes: srcSet ? sizes : undefined } : undefined };
}

/** Tira o placeholder quando a imagem carrega (mesmo se carregou antes da hidratação). */
export function clearPlaceholder(img: HTMLImageElement | null) {
  if (!img) return;
  const clear = () => {
    img.style.backgroundImage = "";
    img.style.backgroundSize = "";
    img.style.backgroundPosition = "";
    img.style.backgroundRepeat = "";
  };
  if (img.complete && img.naturalWidth > 0) clear();
  else img.addEventListener("load", clear, { once: true });
}

export function Image(props: ImageProps) {
  const { props: attributes, preload: hint } = getImageProps(props);
  const render = useRenderAssets();
  if (hint && typeof window === "undefined") {
    // Preload no <head> (o React leva para lá) e no header `Link` da resposta.
    preload(attributes.src, {
      as: "image",
      fetchPriority: "high",
      imageSrcSet: hint.srcSet,
      imageSizes: hint.sizes,
    });
    render?.preloads.push({ href: attributes.src, as: "image", imageSrcSet: hint.srcSet, imageSizes: hint.sizes });
  }
  const hasPlaceholder = attributes.style?.backgroundImage !== undefined;
  // biome-ignore lint/a11y/useAltText: `alt` é obrigatório nas props
  return <img {...attributes} ref={hasPlaceholder ? clearPlaceholder : undefined} />;
}
