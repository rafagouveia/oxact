// i18n com parâmetro de raiz (`app/[lang]/...`), como o App Router do Next.
//
// A negociação (`Accept-Language` e o cookie de preferência) e o redirect para
// o prefixo ficam no Rust, antes de qualquer JS (crates/server/src/i18n.rs).
// Aqui fica o que o navegador e o SSR precisam saber igual: o locale de uma
// URL, como o `Link` mantém o locale, e os `hreflang` da metadata.
//
// Três formas de um caminho:
//
// - interna: a que a tabela de rotas casa, sempre com o locale (`/en/sobre`);
// - do router (`usePathname()`): a interna sem o locale padrão quando ele não
//   leva prefixo (`prefixDefault: false`): `/sobre`. Igual no SSR e no
//   navegador, qualquer que seja o domínio;
// - do navegador: a da barra de endereço. Só difere da do router com
//   `domains` (no domínio de um locale, ele não leva prefixo).
//
// A config vem do plugin (`globalThis.__OXACT_I18N__`, ver
// `virtual:oxact/i18n`); sem `i18n` na config, tudo aqui é identidade.
// Sem React: o grafo `react-server` (RSC) também importa este arquivo.

import type { Params, Segment } from "./types";

export interface I18nDomain {
  domain: string;
  defaultLocale: string;
}

/** A config já normalizada pelo plugin. */
export interface I18nConfig {
  locales: string[];
  defaultLocale: string;
  /** O locale padrão também leva prefixo (`/pt/...`). Padrão: `false`. */
  prefixDefault: boolean;
  /** Nome do parâmetro de raiz (padrão: `lang`, a pasta `app/[lang]`). */
  param: string;
  domains: I18nDomain[];
}

/** A config do app, ou `null` sem i18n. */
export function i18nConfig(): I18nConfig | null {
  return ((globalThis as { __OXACT_I18N__?: I18nConfig | null }).__OXACT_I18N__ ?? null) || null;
}

function firstSegment(path: string): string {
  const end = path.indexOf("/", 1);
  return end < 0 ? path.slice(1) : path.slice(1, end);
}

function rest(path: string): string {
  const end = path.indexOf("/", 1);
  return end < 0 ? "" : path.slice(end);
}

/** O locale do prefixo do caminho, ou `null`. */
export function localeOf(path: string, config = i18nConfig()): string | null {
  if (!config) return null;
  const first = firstSegment(path);
  return config.locales.includes(first) ? first : null;
}

/** O locale padrão no domínio (com `domains`) ou o global. */
export function defaultLocaleFor(hostname: string | undefined, config = i18nConfig()): string | null {
  if (!config) return null;
  const host = hostname?.toLowerCase();
  return config.domains.find((d) => d.domain.toLowerCase() === host)?.defaultLocale ?? config.defaultLocale;
}

/** A rota começa pelo parâmetro do locale (`app/[lang]/...`)? */
export function isLocalizedRoute(route: { segments: Segment[] }, config = i18nConfig()): boolean {
  const first = route.segments[0];
  return Boolean(config && first?.type === "dynamic" && first.name === config.param);
}

/** Caminho interno → caminho do router (sem o prefixo do padrão, se ele não leva). */
export function routerPath(path: string, config = i18nConfig()): string {
  if (!config || config.prefixDefault || localeOf(path, config) !== config.defaultLocale) return path;
  return rest(path) || "/";
}

/**
 * Caminho do navegador (ou do router) → interno. `isPlain` diz se o caminho
 * já casa uma rota fora de `[lang]` (fica como está, como no Rust).
 */
export function internalPath(
  path: string,
  options: { hostname?: string; isPlain?: (path: string) => boolean } = {},
  config = i18nConfig(),
): string {
  if (!config || localeOf(path, config)) return path;
  if (options.isPlain?.(path)) return path;
  const locale = defaultLocaleFor(options.hostname, config) ?? config.defaultLocale;
  return `/${locale}${path === "/" ? "" : path}`;
}

/**
 * Caminho do navegador → o do router, sem a tabela de rotas (o navegador no
 * modo RSC). Um caminho sem locale fica como está, salvo no domínio de um
 * locale (lá ele é desse locale).
 */
export function routerPathOf(path: string, hostname?: string, config = i18nConfig()): string {
  if (!config) return path;
  if (localeOf(path, config)) return routerPath(path, config);
  const host = hostname?.toLowerCase();
  const domain = config.domains.find((d) => d.domain.toLowerCase() === host);
  if (!domain || (domain.defaultLocale === config.defaultLocale && !config.prefixDefault)) return path;
  return routerPath(`/${domain.defaultLocale}${path === "/" ? "" : path}`, config);
}

/** Caminho interno (ou do router) → o da barra de endereço no domínio atual. */
export function browserPath(path: string, hostname?: string, config = i18nConfig()): string {
  if (!config) return path;
  const locale = localeOf(path, config);
  if (!locale) return path;
  const host = hostname?.toLowerCase();
  const domain = config.domains.find((d) => d.domain.toLowerCase() === host);
  const unprefixed = domain ? domain.defaultLocale === locale : !config.prefixDefault && locale === config.defaultLocale;
  return unprefixed ? rest(path) || "/" : path;
}

/**
 * Um `href` do app no locale dado: `/sobre` → `/en/sobre` (ou `/sobre`, se
 * `en` é o padrão sem prefixo). Endereços externos, âncoras e caminhos que já
 * têm um locale ficam como estão.
 */
export function localizeHref(href: string, locale: string, config = i18nConfig()): string {
  if (!config || !href.startsWith("/") || href.startsWith("//")) return href;
  const cut = href.search(/[?#]/);
  const path = cut < 0 ? href : href.slice(0, cut);
  const tail = cut < 0 ? "" : href.slice(cut);
  if (localeOf(path, config)) return href;
  if (locale === config.defaultLocale && !config.prefixDefault) return href;
  return `/${locale}${path === "/" ? "" : path}${tail}`;
}

/** Os mesmos parâmetros, com outro locale, no caminho da rota. */
function buildPath(segments: Segment[], params: Params): string {
  const parts: string[] = [];
  for (const segment of segments) {
    if (segment.type === "static") parts.push(segment.value);
    else if (segment.type === "dynamic") parts.push(encodeURIComponent(String(params[segment.name] ?? "")));
    else {
      const value = params[segment.name];
      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
        parts.push(encodeURIComponent(String(item)));
      }
    }
  }
  return `/${parts.join("/")}`;
}

/** Onde o locale aparece publicado: no domínio dele (sem prefixo) ou com o caminho do router. */
function publicHref(path: string, locale: string, config: I18nConfig): string {
  const domain = config.domains.find((d) => d.defaultLocale === locale);
  if (domain) return `https://${domain.domain}${rest(path) || "/"}`;
  return routerPath(path, config);
}

/**
 * `alternates.languages` de uma página em `[lang]`: um link por locale, mais o
 * `x-default`. Relativos, salvo com `domains`; `metadataBase` os completa.
 */
export function localeAlternates(
  route: { segments: Segment[] },
  params: Params,
  config = i18nConfig(),
): Record<string, string> | null {
  if (!config || !isLocalizedRoute(route, config)) return null;
  const languages: Record<string, string> = {};
  for (const locale of config.locales) {
    languages[locale] = publicHref(buildPath(route.segments, { ...params, [config.param]: locale }), locale, config);
  }
  languages["x-default"] = languages[config.defaultLocale];
  return languages;
}

/**
 * `alternates.languages` de um caminho sem locale (`/sobre`): para o
 * `sitemap.ts` e para quem monta a metadata à mão.
 */
export function alternatesFor(path: string, config = i18nConfig()): Record<string, string> {
  if (!config) return {};
  const languages: Record<string, string> = {};
  for (const locale of config.locales) {
    languages[locale] = publicHref(`/${locale}${path === "/" ? "" : path}`, locale, config);
  }
  languages["x-default"] = languages[config.defaultLocale];
  return languages;
}
