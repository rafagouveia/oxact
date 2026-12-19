// Metadata das rotas no formato do Next (`metadata`, `generateMetadata`,
// `viewport`): resolvida do layout raiz até a página e renderizada como tags
// que o React 19 leva para o `<head>`.

import type { ReactNode } from "react";
import type { Params } from "./types";

export type TitleTemplate = { default: string; template?: string } | { absolute: string; template?: string };
export type Title = string | TitleTemplate;

export interface Author {
  name?: string;
  url?: string;
}

export type RobotsValue =
  | string
  | {
      index?: boolean;
      follow?: boolean;
      noarchive?: boolean;
      nosnippet?: boolean;
      noimageindex?: boolean;
      notranslate?: boolean;
      nocache?: boolean;
      "max-snippet"?: number;
      "max-image-preview"?: "none" | "standard" | "large";
      "max-video-preview"?: number | string;
    };
export type Robots = RobotsValue | (Exclude<RobotsValue, string> & { googleBot?: RobotsValue });

export interface OgImage {
  url: string | URL;
  secureUrl?: string | URL;
  alt?: string;
  type?: string;
  width?: number | string;
  height?: number | string;
}
export type OgImages = string | URL | OgImage | (string | URL | OgImage)[];

export interface OpenGraph {
  title?: string;
  description?: string;
  url?: string | URL;
  siteName?: string;
  locale?: string;
  alternateLocale?: string | string[];
  type?: string;
  images?: OgImages;
  videos?: OgImages;
  audio?: OgImages;
  determiner?: string;
  publishedTime?: string;
  modifiedTime?: string;
  expirationTime?: string;
  authors?: string | string[];
  section?: string;
  tags?: string | string[];
}

export interface Twitter {
  card?: "summary" | "summary_large_image" | "app" | "player";
  site?: string;
  siteId?: string;
  creator?: string;
  creatorId?: string;
  title?: string;
  description?: string;
  images?: OgImages;
}

export interface IconDescriptor {
  url: string | URL;
  type?: string;
  sizes?: string;
  media?: string;
  rel?: string;
  color?: string;
}
type IconList = string | URL | IconDescriptor | (string | URL | IconDescriptor)[];
export type Icons =
  | IconList
  | { icon?: IconList; shortcut?: IconList; apple?: IconList; other?: IconDescriptor | IconDescriptor[] };

export interface Alternates {
  canonical?: string | URL | null;
  /** `{ "pt-BR": "/pt", "en-US": "/en", "x-default": "/" }` → `hreflang`. */
  languages?: Record<string, string | URL>;
  media?: Record<string, string | URL>;
  types?: Record<string, string | URL>;
}

export interface Metadata {
  /** Base das URLs relativas (Open Graph, canonical, alternates). */
  metadataBase?: string | URL | null;
  title?: Title | null;
  description?: string | null;
  applicationName?: string;
  authors?: Author | Author[];
  generator?: string;
  keywords?: string | string[];
  referrer?: string;
  creator?: string;
  publisher?: string;
  category?: string;
  classification?: string;
  robots?: Robots | null;
  alternates?: Alternates | null;
  icons?: Icons | null;
  manifest?: string | URL | null;
  openGraph?: OpenGraph | null;
  twitter?: Twitter | null;
  verification?: { google?: string | string[]; yahoo?: string | string[]; yandex?: string | string[]; me?: string | string[]; other?: Record<string, string | string[]> };
  appleWebApp?: boolean | { capable?: boolean; title?: string; statusBarStyle?: "default" | "black" | "black-translucent" };
  formatDetection?: { telephone?: boolean; date?: boolean; address?: boolean; email?: boolean; url?: boolean };
  /** Metas livres: `{ "fb:app_id": "123" }`. */
  other?: Record<string, string | number | (string | number)[]>;
  /** Legado do Next 13: hoje fica em `viewport`. */
  themeColor?: Viewport["themeColor"];
}

export type ThemeColor = string | { color: string; media?: string };

export interface Viewport {
  width?: string | number;
  height?: string | number;
  initialScale?: number;
  minimumScale?: number;
  maximumScale?: number;
  userScalable?: boolean;
  viewportFit?: "auto" | "cover" | "contain";
  interactiveWidget?: "resizes-visual" | "resizes-content" | "overlays-content";
  themeColor?: ThemeColor | ThemeColor[];
  colorScheme?: string;
}

export interface MetadataArgs {
  params: Params;
  searchParams: URLSearchParams;
  /** Dados do loader da rota, se houver. */
  data?: unknown;
}

/** O que um nível (layout, page ou page.server) pode exportar. */
export interface MetadataSource {
  metadata?: Metadata;
  generateMetadata?: (args: MetadataArgs, parent: Promise<ResolvedMetadata>) => Metadata | Promise<Metadata>;
  viewport?: Viewport;
  generateViewport?: (args: MetadataArgs) => Viewport | Promise<Viewport>;
}

/** Metadata já resolvida: o título vira texto, o resto é JSON. */
export interface ResolvedMetadata extends Omit<Metadata, "title" | "metadataBase"> {
  title?: string | null;
  metadataBase?: string | null;
  viewport?: Viewport;
}

interface Merging {
  metadata: ResolvedMetadata;
  template: string | null;
}

/** Junta um nível ao acumulado: chave por chave, o filho troca o valor inteiro. */
function mergeLevel(state: Merging, metadata: Metadata | undefined, viewport: Viewport | undefined): Merging {
  const next: ResolvedMetadata = { ...state.metadata };
  let template = state.template;
  if (metadata) {
    for (const [key, value] of Object.entries(metadata)) {
      if (value === undefined) continue;
      if (key === "title") continue;
      if (key === "metadataBase") {
        next.metadataBase = value === null ? null : String(value);
        continue;
      }
      if (key === "themeColor") {
        next.viewport = { ...next.viewport, themeColor: value as Viewport["themeColor"] };
        continue;
      }
      (next as Record<string, unknown>)[key] = value;
    }
    const title = metadata.title;
    if (title !== undefined) {
      if (title === null) {
        next.title = null;
      } else if (typeof title === "string") {
        next.title = state.template ? state.template.replace("%s", title) : title;
      } else if ("absolute" in title) {
        next.title = title.absolute;
        if (title.template) template = title.template;
      } else {
        next.title = title.default;
        if (title.template) template = title.template;
      }
    }
  }
  if (viewport) next.viewport = { ...next.viewport, ...viewport };
  return { metadata: next, template };
}

/** Metadata estática (sem `generate*`) de uma cadeia de módulos. */
export function staticMetadata(chain: (MetadataSource | undefined)[]): ResolvedMetadata {
  let state: Merging = { metadata: {}, template: null };
  for (const module of chain) state = mergeLevel(state, module?.metadata, module?.viewport);
  return state.metadata;
}

/** Algum nível gera a metadata por função (precisa de dados da requisição)? */
export function hasDynamicMetadata(chain: (MetadataSource | undefined)[]): boolean {
  return chain.some((m) => typeof m?.generateMetadata === "function" || typeof m?.generateViewport === "function");
}

/**
 * Resolve a cadeia, rodando `generateMetadata`/`generateViewport` de cada
 * nível em ordem. Cada função recebe a metadata dos níveis acima (`parent`).
 */
export async function resolveMetadata(
  chain: (MetadataSource | undefined)[],
  args: MetadataArgs,
): Promise<ResolvedMetadata> {
  let state: Merging = { metadata: {}, template: null };
  for (const module of chain) {
    if (!module) continue;
    let metadata = module.metadata;
    let viewport = module.viewport;
    if (typeof module.generateMetadata === "function") {
      metadata = await module.generateMetadata(args, Promise.resolve(state.metadata));
    }
    if (typeof module.generateViewport === "function") viewport = await module.generateViewport(args);
    state = mergeLevel(state, metadata, viewport);
  }
  // Só JSON: vai para a hidratação e para a navegação no cliente.
  return JSON.parse(JSON.stringify(state.metadata)) as ResolvedMetadata;
}

function absolute(url: string | URL | undefined | null, base: string | null | undefined): string | undefined {
  if (url === undefined || url === null) return undefined;
  const text = String(url);
  if (!base) return text;
  try {
    return new URL(text, base).toString();
  } catch {
    return text;
  }
}

function list<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function robotsContent(value: RobotsValue): string {
  if (typeof value === "string") return value;
  const parts: string[] = [];
  if (value.index !== undefined) parts.push(value.index ? "index" : "noindex");
  if (value.follow !== undefined) parts.push(value.follow ? "follow" : "nofollow");
  for (const flag of ["noarchive", "nosnippet", "noimageindex", "notranslate", "nocache"] as const) {
    if (value[flag]) parts.push(flag);
  }
  for (const key of ["max-snippet", "max-image-preview", "max-video-preview"] as const) {
    if (value[key] !== undefined) parts.push(`${key}:${value[key]}`);
  }
  return parts.join(", ");
}

function viewportContent(viewport: Viewport): string | undefined {
  const parts: string[] = [];
  const add = (key: string, value: unknown) => {
    if (value !== undefined) parts.push(`${key}=${typeof value === "boolean" ? (value ? "yes" : "no") : value}`);
  };
  add("width", viewport.width);
  add("height", viewport.height);
  add("initial-scale", viewport.initialScale);
  add("minimum-scale", viewport.minimumScale);
  add("maximum-scale", viewport.maximumScale);
  add("user-scalable", viewport.userScalable);
  add("viewport-fit", viewport.viewportFit);
  add("interactive-widget", viewport.interactiveWidget);
  return parts.length ? parts.join(", ") : undefined;
}

type Tag = [kind: "meta" | "link", attributes: Record<string, string>];

/** Lista as tags na ordem do Next (título à parte). */
export function metadataTags(metadata: ResolvedMetadata): Tag[] {
  const base = metadata.metadataBase ?? null;
  const tags: Tag[] = [];
  const meta = (attributes: Record<string, string | undefined>) => {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) clean[key] = value;
    if (clean.content !== undefined) tags.push(["meta", clean]);
  };
  const link = (attributes: Record<string, string | undefined>) => {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) clean[key] = value;
    if (clean.href !== undefined) tags.push(["link", clean]);
  };
  const named = (name: string, content: unknown) => {
    if (content === undefined || content === null) return;
    meta({ name, content: Array.isArray(content) ? content.join(", ") : String(content) });
  };
  const property = (name: string, content: unknown) => {
    for (const item of list(content as unknown)) {
      if (item !== undefined && item !== null) meta({ property: name, content: String(item) });
    }
  };

  named("description", metadata.description);
  named("application-name", metadata.applicationName);
  for (const author of list(metadata.authors)) {
    if (author.url) link({ rel: "author", href: absolute(author.url, base) });
    named("author", author.name);
  }
  if (metadata.manifest) link({ rel: "manifest", href: absolute(metadata.manifest, base) });
  named("generator", metadata.generator);
  named("keywords", metadata.keywords);
  named("referrer", metadata.referrer);
  named("creator", metadata.creator);
  named("publisher", metadata.publisher);
  if (metadata.robots) {
    const robots = metadata.robots;
    named("robots", robotsContent(robots));
    if (typeof robots === "object" && "googleBot" in robots && robots.googleBot) {
      named("googlebot", robotsContent(robots.googleBot));
    }
  }
  named("category", metadata.category);
  named("classification", metadata.classification);

  const alternates = metadata.alternates;
  if (alternates) {
    if (alternates.canonical) link({ rel: "canonical", href: absolute(alternates.canonical, base) });
    for (const [lang, href] of Object.entries(alternates.languages ?? {})) {
      link({ rel: "alternate", hrefLang: lang, href: absolute(href, base) });
    }
    for (const [media, href] of Object.entries(alternates.media ?? {})) {
      link({ rel: "alternate", media, href: absolute(href, base) });
    }
    for (const [type, href] of Object.entries(alternates.types ?? {})) {
      link({ rel: "alternate", type, href: absolute(href, base) });
    }
  }

  const verification = metadata.verification;
  if (verification) {
    named("google-site-verification", verification.google);
    named("y_key", verification.yahoo);
    named("yandex-verification", verification.yandex);
    named("me", verification.me);
    for (const [name, value] of Object.entries(verification.other ?? {})) named(name, value);
  }

  const apple = metadata.appleWebApp;
  if (apple) {
    const options = apple === true ? {} : apple;
    if (apple === true || options.capable !== false) named("mobile-web-app-capable", "yes");
    named("apple-mobile-web-app-title", options.title);
    named("apple-mobile-web-app-status-bar-style", options.statusBarStyle);
  }
  if (metadata.formatDetection) {
    const off = Object.entries(metadata.formatDetection)
      .filter(([, value]) => value === false)
      .map(([key]) => `${key}=no`);
    if (off.length) named("format-detection", off.join(", "));
  }

  const og = metadata.openGraph;
  if (og) {
    property("og:title", og.title);
    property("og:description", og.description);
    if (og.url) property("og:url", absolute(og.url, base));
    property("og:site_name", og.siteName);
    property("og:locale", og.locale);
    property("og:locale:alternate", og.alternateLocale);
    property("og:determiner", og.determiner);
    property("og:type", og.type ?? (og.title ? "website" : undefined));
    const media = (kind: "image" | "video" | "audio", items: OgImages | undefined) => {
      for (const item of list(items as unknown as (string | URL | OgImage)[])) {
        const entry: OgImage = typeof item === "string" || item instanceof URL ? { url: item } : item;
        property(`og:${kind}`, absolute(entry.url, base));
        if (entry.secureUrl) property(`og:${kind}:secure_url`, absolute(entry.secureUrl, base));
        property(`og:${kind}:type`, entry.type);
        property(`og:${kind}:width`, entry.width);
        property(`og:${kind}:height`, entry.height);
        property(`og:${kind}:alt`, entry.alt);
      }
    };
    media("image", og.images);
    media("video", og.videos);
    media("audio", og.audio);
    property("article:published_time", og.publishedTime);
    property("article:modified_time", og.modifiedTime);
    property("article:expiration_time", og.expirationTime);
    property("article:author", og.authors);
    property("article:section", og.section);
    property("article:tag", og.tags);
  }

  const twitter = metadata.twitter;
  if (twitter) {
    const images = list(twitter.images as unknown as (string | URL | OgImage)[]);
    named("twitter:card", twitter.card ?? (images.length ? "summary_large_image" : "summary"));
    named("twitter:site", twitter.site);
    named("twitter:site:id", twitter.siteId);
    named("twitter:creator", twitter.creator);
    named("twitter:creator:id", twitter.creatorId);
    named("twitter:title", twitter.title);
    named("twitter:description", twitter.description);
    for (const item of images) {
      const entry: OgImage = typeof item === "string" || item instanceof URL ? { url: item } : item;
      named("twitter:image", absolute(entry.url, base));
      named("twitter:image:alt", entry.alt);
    }
  }

  const icons = metadata.icons;
  if (icons) {
    const isGroups =
      typeof icons === "object" &&
      !(icons instanceof URL) &&
      !Array.isArray(icons) &&
      !("url" in icons);
    const groups = isGroups
      ? (icons as Exclude<Icons, IconList>)
      : { icon: icons as IconList };
    const emit = (rel: string, items: IconList | IconDescriptor[] | undefined) => {
      for (const item of list(items as unknown as (string | URL | IconDescriptor)[])) {
        const entry: IconDescriptor = typeof item === "string" || item instanceof URL ? { url: item } : item;
        link({
          rel: entry.rel ?? rel,
          href: absolute(entry.url, base),
          type: entry.type,
          sizes: entry.sizes,
          media: entry.media,
          color: entry.color,
        });
      }
    };
    emit("icon", groups.icon);
    emit("shortcut icon", groups.shortcut);
    emit("apple-touch-icon", groups.apple);
    emit("icon", groups.other);
  }

  for (const [name, value] of Object.entries(metadata.other ?? {})) {
    for (const item of list(value)) named(name, item);
  }

  const viewport = metadata.viewport;
  if (viewport) {
    named("viewport", viewportContent(viewport));
    for (const color of list(viewport.themeColor)) {
      if (typeof color === "string") meta({ name: "theme-color", content: color });
      else meta({ name: "theme-color", content: color.color, media: color.media });
    }
    named("color-scheme", viewport.colorScheme);
  }
  return tags;
}

/** React 19 eleva `<title>`, `<meta>` e `<link>` para o `<head>` sozinho. */
export function MetadataTags({ metadata, head }: { metadata: ResolvedMetadata; head?: ReactNode }) {
  const tags = metadataTags(metadata);
  return (
    <>
      {head}
      {metadata.title ? <title>{metadata.title}</title> : null}
      {tags.map(([kind, attributes], index) => {
        const key = `${index}`;
        return kind === "meta" ? <meta key={key} {...attributes} /> : <link key={key} {...attributes} />;
      })}
    </>
  );
}
