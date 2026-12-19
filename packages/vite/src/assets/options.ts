// Opções de assets (Fase 12): imagens, CSS inline, detecção de página sem JS,
// Speculation Rules e orçamento por rota.
//
// Um ponto só, `resolveAssetOptions`, junta as duas fontes. Precedência, do
// mais forte para o mais fraco:
//
// 1. variáveis de ambiente e flags do build (`OXACT_AUTO_HYDRATE=0`,
//    `OXACT_STRICT_BUDGETS=1` / `--strict-budgets`);
// 2. `oxact({ ... })` no vite.config, campo a campo (útil em testes e
//    para sobrescrever num app só);
// 3. `oxact.config.ts` (o lugar recomendado);
// 4. os padrões abaixo.
//
// Dentro de `images` e `budgets` a mistura também é campo a campo.

export interface RemotePattern {
  protocol?: "http" | "https";
  hostname: string;
  port?: string;
  pathname?: string;
  search?: string;
}

export interface ImageOptions {
  /** Imagens externas permitidas no otimizador. */
  remotePatterns?: RemotePattern[];
  /** Larguras permitidas (padrão: as do Next 16). */
  sizes?: number[];
  /** Formatos de saída, em ordem de preferência (padrão: AVIF e WebP). */
  formats?: ("avif" | "webp")[];
  /** Qualidades permitidas (padrão: `[75]`). */
  qualities?: number[];
  /** Imagem acima disso (bytes) servida sem `<Image>` gera aviso no build. */
  warnAbove?: number;
  /** Sem otimizador: `<Image>` usa o `src` como está. */
  unoptimized?: boolean;
  /** Teto de pixels decodificados (padrão: 50 milhões). */
  maxPixels?: number;
  /** Teto de bytes do arquivo de entrada (padrão: 25 MB). */
  maxInputBytes?: number;
  /** Segundos mínimos de cache de imagem externa (padrão: 4 h). */
  minimumCacheTTL?: number;
  /** Só para testes: permite host que resolve para IP local. */
  dangerouslyAllowLocalIP?: boolean;
}

/** Limites por rota, em bytes comprimidos (brotli). */
export interface BudgetOptions {
  js?: number;
  css?: number;
  fonts?: number;
  images?: number;
  /** Estouro vira erro no build, não aviso. */
  strict?: boolean;
}

export interface AssetOptions {
  images?: ImageOptions;
  /**
   * CSS crítico inline: se todo o CSS da rota couber neste teto (bytes em
   * brotli), vai em `<style>` no HTML; senão, em `<link>`. `false` desliga.
   * Padrão: 14 KB (a primeira janela do TCP).
   */
  inlineCss?: number | false;
  /**
   * Página sem interação não leva JS: o build detecta estado, efeitos,
   * handlers e componentes `"use client"` no grafo da rota. Padrão: ligado.
   * `export const hydrate = true | false` no `page.server.ts` sempre vence.
   */
  autoHydrate?: boolean;
  /**
   * Speculation Rules nas páginas sem JS (onde não há o prefetch do
   * cliente): `prefetch` (padrão), `prerender` ou `false`.
   */
  speculation?: "prefetch" | "prerender" | false;
  budgets?: BudgetOptions;
}

/** O que o `oxact.config.ts` traz para cá (`images` e os campos de topo). */
export interface ConfigAssetOptions {
  images?: Omit<ImageOptions, "formats"> & {
    /** Formato do Next: somado a `sizes`. */
    deviceSizes?: number[];
    imageSizes?: number[];
    formats?: ("avif" | "webp" | "image/avif" | "image/webp")[];
  };
  inlineCss?: number | false;
  autoHydrate?: boolean;
  speculation?: "prefetch" | "prerender" | false;
  budgets?: BudgetOptions;
}

function defined<T extends object>(value: T | undefined): Partial<T> {
  if (!value) return {};
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Junta config e plugin (o plugin vence, campo a campo). */
export function mergeAssetOptions(plugin: AssetOptions = {}, file: ConfigAssetOptions = {}): AssetOptions {
  const fileImages = file.images ?? {};
  const sizes = [...(fileImages.sizes ?? []), ...(fileImages.deviceSizes ?? []), ...(fileImages.imageSizes ?? [])];
  const formats = fileImages.formats?.map((f) => f.replace(/^image\//, "") as "avif" | "webp");
  const images: ImageOptions = {
    ...defined({ ...fileImages, deviceSizes: undefined, imageSizes: undefined }),
    ...(sizes.length ? { sizes } : {}),
    ...(formats ? { formats } : {}),
    ...defined(plugin.images),
  } as ImageOptions;
  delete (images as { deviceSizes?: unknown }).deviceSizes;
  delete (images as { imageSizes?: unknown }).imageSizes;
  return {
    images,
    inlineCss: plugin.inlineCss ?? file.inlineCss,
    autoHydrate: plugin.autoHydrate ?? file.autoHydrate,
    speculation: plugin.speculation ?? file.speculation,
    budgets: { ...defined(file.budgets), ...defined(plugin.budgets) },
  };
}

export interface ResolvedAssetOptions {
  images: {
    remotePatterns: RemotePattern[];
    sizes: number[];
    formats: ("avif" | "webp")[];
    qualities: number[];
    warnAbove: number;
    unoptimized: boolean;
    maxPixels: number;
    maxInputBytes: number;
    minimumCacheTTL: number;
    dangerouslyAllowLocalIP: boolean;
  };
  inlineCss: number;
  autoHydrate: boolean;
  speculation: "prefetch" | "prerender" | false;
  budgets: Required<BudgetOptions>;
}

export const DEFAULT_SIZES = [32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840];
const KB = 1024;

export function resolveAssetOptions(plugin: AssetOptions = {}, file?: ConfigAssetOptions): ResolvedAssetOptions {
  const options = mergeAssetOptions(plugin, file);
  const images = options.images ?? {};
  const env = (name: string) => process.env[name];
  const sizes = [...new Set((images.sizes?.length ? images.sizes : DEFAULT_SIZES).filter((w) => w > 0 && w <= 8192))].sort(
    (a, b) => a - b,
  );
  return {
    images: {
      remotePatterns: images.remotePatterns ?? [],
      sizes,
      formats: images.formats?.length ? images.formats : ["avif", "webp"],
      qualities: images.qualities?.length ? images.qualities : [75],
      warnAbove: images.warnAbove ?? 200 * KB,
      unoptimized: images.unoptimized ?? false,
      maxPixels: images.maxPixels ?? 50_000_000,
      maxInputBytes: images.maxInputBytes ?? 25 * 1024 * KB,
      minimumCacheTTL: images.minimumCacheTTL ?? 4 * 60 * 60,
      dangerouslyAllowLocalIP: images.dangerouslyAllowLocalIP ?? false,
    },
    inlineCss: options.inlineCss === false ? 0 : (options.inlineCss ?? 14 * KB),
    autoHydrate: env("OXACT_AUTO_HYDRATE") === "0" ? false : (options.autoHydrate ?? true),
    speculation: options.speculation ?? "prefetch",
    budgets: {
      js: options.budgets?.js ?? 100 * KB,
      css: options.budgets?.css ?? 30 * KB,
      fonts: options.budgets?.fonts ?? 150 * KB,
      images: options.budgets?.images ?? 500 * KB,
      strict: env("OXACT_STRICT_BUDGETS") === "1" || (options.budgets?.strict ?? false),
    },
  };
}

/** O `config.json` do otimizador (lido pelo Rust: `oxact-assets`). */
export function imageServiceConfig(options: ResolvedAssetOptions) {
  const images = options.images;
  return {
    sizes: images.sizes,
    qualities: images.qualities,
    formats: images.formats,
    remotePatterns: images.remotePatterns,
    maxInputBytes: images.maxInputBytes,
    maxPixels: images.maxPixels,
    minimumCacheTtl: images.minimumCacheTTL,
    dangerouslyAllowLocalIp: images.dangerouslyAllowLocalIP,
  };
}

/** O que o componente `<Image>` precisa saber, no servidor e no navegador. */
export function imageRuntimeConfig(options: ResolvedAssetOptions) {
  return {
    sizes: options.images.sizes,
    qualities: options.images.qualities,
    path: "/_oxact/image",
    unoptimized: options.images.unoptimized,
  };
}
