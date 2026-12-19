// `oxact.config.ts` (ADR-0015): avaliado no Node pelo plugin, no build e
// no dev, e entregue ao Rust como JSON (`dist/server/oxact.json`). O Rust
// aplica redirects, rewrites e headers sem rodar JS.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runnerImport } from "vite";

/** Condição de uma regra: header, cookie, query ou host. */
export interface RouteCondition {
  type: "header" | "cookie" | "query" | "host";
  /** Nome do header, cookie ou parâmetro (ignorado para `host`). */
  key?: string;
  /** Expressão regular (casa o valor inteiro). Sem valor: basta existir. */
  value?: string;
}

export interface Redirect {
  /** Padrão no estilo do Next: `/blog/:slug`, `/docs/:path*`, `/(.*)`. */
  source: string;
  /** Destino; `:slug` é trocado pelo valor capturado. */
  destination: string;
  /** `true` → 308; `false` → 307. */
  permanent?: boolean;
  /** 301, 302, 303, 307 ou 308 (vence `permanent`). */
  statusCode?: 301 | 302 | 303 | 307 | 308;
  has?: RouteCondition[];
  missing?: RouteCondition[];
}

export interface Rewrite {
  source: string;
  /** Caminho interno do app (não muda a URL do navegador). */
  destination: string;
  has?: RouteCondition[];
  missing?: RouteCondition[];
}

export interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
  has?: RouteCondition[];
  missing?: RouteCondition[];
}

export interface Rewrites {
  /** Antes dos arquivos estáticos e das rotas. */
  beforeFiles?: Rewrite[];
  /** Depois dos arquivos e das rotas estáticas, antes das dinâmicas (padrão de uma lista simples). */
  afterFiles?: Rewrite[];
  /** Só quando nenhuma rota casou. */
  fallback?: Rewrite[];
}

/**
 * `<Image>` e `/_oxact/image` (Fase 12). As mesmas opções de
 * `oxact({ images })`; o plugin vence campo a campo (assets/options.ts).
 */
export interface ImagesConfig {
  remotePatterns?: { protocol?: "http" | "https"; hostname: string; port?: string; pathname?: string; search?: string }[];
  /** Larguras permitidas (`srcset`). `deviceSizes` e `imageSizes`, se vierem, somam a esta lista. */
  sizes?: number[];
  deviceSizes?: number[];
  imageSizes?: number[];
  /** Em ordem de preferência; aceita `"avif"` ou `"image/avif"`. */
  formats?: ("avif" | "webp" | "image/avif" | "image/webp")[];
  qualities?: number[];
  minimumCacheTTL?: number;
  /** Imagem acima disso (bytes) servida sem `<Image>` gera aviso no build. */
  warnAbove?: number;
  unoptimized?: boolean;
  maxPixels?: number;
  maxInputBytes?: number;
  dangerouslyAllowLocalIP?: boolean;
}

/** Só o necessário por rota (Fase 12). */
export interface AssetsConfig {
  /** Teto do CSS inline por página, em bytes de brotli (padrão 14 KB); `false` desliga. */
  inlineCss?: number | false;
  /** Página sem interação sai sem JS (padrão: sim). */
  autoHydrate?: boolean;
  /** Speculation Rules nas páginas sem JS (padrão: `"prefetch"`). */
  speculation?: "prefetch" | "prerender" | false;
  /** Orçamento por rota, em bytes comprimidos. */
  budgets?: { js?: number; css?: number; fonts?: number; images?: number; strict?: boolean };
}

/**
 * i18n com parâmetro de raiz (`app/[lang]/...`). A negociação e o redirect
 * para o prefixo são feitos pelo Rust, antes do JS (proxy incluído).
 */
export interface I18nOptions {
  /** Locales do app, ex.: `["pt-BR", "en"]`. */
  locales: string[];
  defaultLocale: string;
  /**
   * O locale padrão também leva prefixo (`/pt-BR/sobre`). Padrão: `false`
   * (`/sobre`, e só a raiz negocia o idioma, como o i18n do Next).
   */
  prefixDefault?: boolean;
  /** Usar o `Accept-Language` (padrão: sim). O cookie de preferência vale sempre. */
  localeDetection?: boolean;
  /** Cookie de preferência (padrão: `OXACT_LOCALE`). */
  cookie?: string;
  /** Nome do parâmetro de raiz (padrão: `lang`, a pasta `app/[lang]`). */
  param?: string;
  /** Um domínio por locale: nele, o locale vai sem prefixo. */
  domains?: { domain: string; defaultLocale: string }[];
}

/** A config de i18n normalizada (vai ao Rust e, sem o cookie, ao navegador). */
export interface ResolvedI18n {
  locales: string[];
  defaultLocale: string;
  prefixDefault: boolean;
  localeDetection: boolean;
  cookie: string;
  param: string;
  domains: { domain: string; defaultLocale: string }[];
}

type MaybeAsync<T> = T | (() => T | Promise<T>);

export interface OxactConfig {
  redirects?: MaybeAsync<Redirect[]>;
  rewrites?: MaybeAsync<Rewrite[] | Rewrites>;
  headers?: MaybeAsync<HeaderRule[]>;
  /**
   * Proxies confiáveis (CIDR ou IP): só deles o `X-Forwarded-For` é aceito
   * para descobrir o IP do cliente (rate limit, logs).
   */
  trustedProxies?: string[];
  /** Hosts liberados para o `fetch` do servidor, além de `--allow-net`. */
  allowNet?: string[];
  /** Redireciona `/a/` para `/a` (`false`, padrão) ou `/a` para `/a/` (`true`). */
  trailingSlash?: boolean;
  /** Padrões dos route handlers (cada `route.ts` pode trocar). */
  routeHandlers?: { bodyLimit?: number; rateLimit?: { max: number; perSeconds: number } };
  images?: ImagesConfig;
  inlineCss?: AssetsConfig["inlineCss"];
  autoHydrate?: AssetsConfig["autoHydrate"];
  speculation?: AssetsConfig["speculation"];
  budgets?: AssetsConfig["budgets"];
  /** Opções do servidor HTTP. As flags da linha de comando vencem a config. */
  server?: ServerConfig;
  /**
   * React Server Components, só no sentido servidor → cliente (ADR-0014).
   * Layouts e páginas viram Server Components; só o que é "use client" vai ao
   * navegador. Sem a flag, nada do Flight entra no bundle.
   */
  rsc?: boolean;
  /** OpenTelemetry (OTLP/HTTP). As variáveis `OTEL_*` vencem. */
  telemetry?: TelemetryConfig;
  /** Onde fica o cache compartilhado (`cache.set`, tags e ISR). */
  cache?: CacheConfig;
  /** i18n: locales, padrão, prefixo e domínios (Fase 15). */
  i18n?: I18nOptions;
}

/** Traces OpenTelemetry exportados por OTLP/HTTP (protobuf). */
export interface TelemetryConfig {
  /** `false` desliga mesmo com endpoint. */
  enabled?: boolean;
  /** Base do coletor (`http://otel-collector:4318`). */
  endpoint?: string;
  serviceName?: string;
  /** Headers do exportador (ex.: a chave de API do fornecedor). */
  headers?: Record<string, string>;
  /** Fração das requisições sem `traceparent` que geram trace (0 a 1). */
  sampleRate?: number;
}

/** Cache compartilhado: memória na frente e, opcionalmente, Redis ou disco. */
export interface CacheConfig {
  /** Padrão: `memory` (ou `redis` com `REDIS_URL`). */
  store?: "memory" | "redis" | "disk";
  /** Limite da memória (L1) em bytes. Padrão: 256 MiB. */
  maxMemory?: number;
  redis?: { url?: string; prefix?: string };
  /** ISR persistente entre restarts. Padrão: `.oxact/cache`, 1 GiB. */
  disk?: { dir?: string; maxBytes?: number };
}

/** As opções HTTP do servidor (as mesmas das flags de `oxact start`). */
export interface ServerConfig {
  /** Comprimir o HTML renderizado. */
  compression?:
    | boolean
    | { enabled?: boolean; minBytes?: number; brotliQuality?: number; gzipLevel?: number; zstdLevel?: number };
  /** Content-Security-Policy das páginas; `{nonce}` na política vira o nonce da resposta. */
  csp?: "off" | "report-only" | "strict" | { mode?: "off" | "report-only" | "strict"; policy?: string };
  /** Quem pode pôr as páginas num iframe. */
  frameOptions?: "deny" | "sameorigin" | "off";
  /** `false`: sem o header. */
  referrerPolicy?: string | false;
  /** `max-age` do Strict-Transport-Security em segundos; `false` desliga. */
  hsts?: number | false;
  /** Rate limit geral por IP (todas as rotas); `false` desliga. */
  rateLimit?: { max: number; perSeconds: number } | false;
  /**
   * Aquecimento pelo tráfego (Fase 15): conta as URLs cacheáveis mais
   * acessadas, grava em `<dir>/warm.json` e as renderiza no boot, antes de
   * ouvir a porta. `true` liga com os padrões.
   */
  warm?:
    | boolean
    | {
        /** Pasta do `warm.json` (padrão `.oxact`; `OXACT_WARM_DIR` vence). */
        dir?: string;
        /** Quantas URLs gravar e aquecer (padrão 100). */
        top?: number;
        /** Segundos entre gravações (padrão 60; o SIGTERM também grava). */
        interval?: number;
        /** Teto do aquecimento no boot, em ms (padrão 10000; `0` aquece em segundo plano). */
        budgetMs?: number;
        /** `false`: só aquece, sem contar nem gravar. */
        record?: boolean;
      };
  [key: string]: unknown;
}

/** Ajuda de tipos para `oxact.config.ts`. */
export function defineConfig(config: OxactConfig): OxactConfig {
  return config;
}

/** O JSON que o Rust lê. */
export interface ResolvedConfig {
  version: 1;
  redirects: Redirect[];
  rewrites: Required<Rewrites>;
  headers: HeaderRule[];
  trustedProxies: string[];
  allowNet: string[];
  trailingSlash: boolean | null;
  routeHandlers: { bodyLimit?: number; rateLimit?: { max: number; perSeconds: number } };
  images: ImagesConfig;
  /** Lido só pelo plugin (assets/options.ts). */
  assets: AssetsConfig;
  server: ServerConfig;
  /** Modo RSC (ADR-0014). */
  rsc: boolean;
  telemetry?: TelemetryConfig;
  cache?: CacheConfig;
  /** i18n (Fase 15), ou `null`. */
  i18n: ResolvedI18n | null;
}

const FILES = ["oxact.config.ts", "oxact.config.mts", "oxact.config.js", "oxact.config.mjs"];

export function findConfigFile(root: string): string | undefined {
  return FILES.map((name) => resolve(root, name)).find((file) => existsSync(file));
}

export const EMPTY_CONFIG: ResolvedConfig = {
  version: 1,
  redirects: [],
  rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
  headers: [],
  trustedProxies: [],
  allowNet: [],
  trailingSlash: null,
  routeHandlers: {},
  images: {},
  assets: {},
  server: {},
  rsc: false,
  i18n: null,
};

export interface LoadedConfig {
  file?: string;
  config: ResolvedConfig;
  /** Arquivos importados pela config (para o watch do dev). */
  dependencies: string[];
}

/** Avalia o arquivo de config (TS ou JS) no Node e normaliza. */
export async function loadConfig(root: string): Promise<LoadedConfig> {
  const file = findConfigFile(root);
  if (!file) return { config: EMPTY_CONFIG, dependencies: [] };
  const { module, dependencies } = await runnerImport<{ default?: OxactConfig }>(file, {
    root,
    configFile: false,
    logLevel: "error",
    server: { preTransformRequests: false, watch: null },
  });
  const raw = module.default;
  if (!raw || typeof raw !== "object") throw new Error(`${file}: exporte a config como default`);
  return { file, config: await resolveConfig(raw, file), dependencies: [file, ...dependencies] };
}

async function value<T>(input: MaybeAsync<T> | undefined): Promise<T | undefined> {
  return typeof input === "function" ? await (input as () => T | Promise<T>)() : input;
}

function fail(file: string, message: string): never {
  throw new Error(`${file}: ${message}`);
}

function checkConditions(file: string, where: string, list: unknown): RouteCondition[] | undefined {
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) fail(file, `${where}: has/missing precisa ser uma lista`);
  return list.map((item, index) => {
    const condition = item as RouteCondition;
    if (!["header", "cookie", "query", "host"].includes(condition?.type)) {
      fail(file, `${where}[${index}]: type precisa ser header, cookie, query ou host`);
    }
    if (condition.type !== "host" && typeof condition.key !== "string") {
      fail(file, `${where}[${index}]: falta key`);
    }
    if (condition.value !== undefined && typeof condition.value !== "string") {
      fail(file, `${where}[${index}]: value precisa ser texto (expressão regular)`);
    }
    return { type: condition.type, key: condition.key, value: condition.value };
  });
}

function checkSource(file: string, where: string, source: unknown): string {
  if (typeof source !== "string" || !source.startsWith("/")) fail(file, `${where}: source precisa começar com /`);
  return source;
}

export async function resolveConfig(raw: OxactConfig, file = "oxact.config.ts"): Promise<ResolvedConfig> {
  const redirects = (await value(raw.redirects)) ?? [];
  if (!Array.isArray(redirects)) fail(file, "redirects precisa ser uma lista");
  const rewritesRaw = (await value(raw.rewrites)) ?? [];
  const rewrites: Required<Rewrites> = Array.isArray(rewritesRaw)
    ? { beforeFiles: [], afterFiles: rewritesRaw, fallback: [] }
    : {
        beforeFiles: rewritesRaw.beforeFiles ?? [],
        afterFiles: rewritesRaw.afterFiles ?? [],
        fallback: rewritesRaw.fallback ?? [],
      };
  const headers = (await value(raw.headers)) ?? [];
  if (!Array.isArray(headers)) fail(file, "headers precisa ser uma lista");

  const config: ResolvedConfig = {
    version: 1,
    redirects: redirects.map((rule, index) => {
      const where = `redirects[${index}]`;
      if (typeof rule.destination !== "string") fail(file, `${where}: falta destination`);
      if (rule.statusCode !== undefined && ![301, 302, 303, 307, 308].includes(rule.statusCode)) {
        fail(file, `${where}: statusCode precisa ser 301, 302, 303, 307 ou 308`);
      }
      return {
        source: checkSource(file, where, rule.source),
        destination: rule.destination,
        permanent: Boolean(rule.permanent),
        statusCode: rule.statusCode,
        has: checkConditions(file, `${where}.has`, rule.has),
        missing: checkConditions(file, `${where}.missing`, rule.missing),
      };
    }),
    rewrites: Object.fromEntries(
      (["beforeFiles", "afterFiles", "fallback"] as const).map((phase) => [
        phase,
        rewrites[phase].map((rule, index) => {
          const where = `rewrites.${phase}[${index}]`;
          if (typeof rule.destination !== "string" || !rule.destination.startsWith("/")) {
            fail(file, `${where}: destination precisa ser um caminho do app (começando com /)`);
          }
          return {
            source: checkSource(file, where, rule.source),
            destination: rule.destination,
            has: checkConditions(file, `${where}.has`, rule.has),
            missing: checkConditions(file, `${where}.missing`, rule.missing),
          };
        }),
      ]),
    ) as unknown as Required<Rewrites>,
    headers: headers.map((rule, index) => {
      const where = `headers[${index}]`;
      if (!Array.isArray(rule.headers)) fail(file, `${where}: headers precisa ser uma lista de { key, value }`);
      return {
        source: checkSource(file, where, rule.source),
        headers: rule.headers.map((header, i) => {
          if (typeof header?.key !== "string" || typeof header?.value !== "string") {
            fail(file, `${where}.headers[${i}]: key e value precisam ser texto`);
          }
          return { key: header.key, value: header.value };
        }),
        has: checkConditions(file, `${where}.has`, rule.has),
        missing: checkConditions(file, `${where}.missing`, rule.missing),
      };
    }),
    trustedProxies: stringList(file, "trustedProxies", raw.trustedProxies),
    allowNet: stringList(file, "allowNet", raw.allowNet),
    trailingSlash: typeof raw.trailingSlash === "boolean" ? raw.trailingSlash : null,
    routeHandlers: raw.routeHandlers ?? {},
    images: raw.images ?? {},
    assets: {
      inlineCss: raw.inlineCss,
      autoHydrate: raw.autoHydrate,
      speculation: raw.speculation,
      budgets: raw.budgets,
    },
    server: raw.server ?? {},
    rsc: raw.rsc === true,
    telemetry: raw.telemetry,
    cache: raw.cache,
    i18n: resolveI18n(file, raw.i18n),
  };
  // Só JSON (funções e `undefined` somem).
  return JSON.parse(JSON.stringify(config)) as ResolvedConfig;
}

const LOCALE = /^[A-Za-z0-9-]{1,35}$/;

function resolveI18n(file: string, raw: I18nOptions | undefined): ResolvedI18n | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") fail(file, "i18n precisa ser um objeto");
  const locales = stringList(file, "i18n.locales", raw.locales);
  if (locales.length === 0) fail(file, "i18n.locales precisa de pelo menos um locale");
  for (const locale of locales) {
    if (!LOCALE.test(locale)) fail(file, `i18n.locales: ${JSON.stringify(locale)} inválido (letras, números e hífen)`);
  }
  if (new Set(locales).size !== locales.length) fail(file, "i18n.locales tem repetidos");
  if (!locales.includes(raw.defaultLocale)) fail(file, `i18n.defaultLocale ${JSON.stringify(raw.defaultLocale)} não está em i18n.locales`);
  const param = raw.param ?? "lang";
  if (!/^[A-Za-z_$][\w$]*$/.test(param)) fail(file, "i18n.param precisa ser um identificador (o nome da pasta [param])");
  const cookie = raw.cookie ?? "OXACT_LOCALE";
  if (!/^[A-Za-z0-9_-]+$/.test(cookie)) fail(file, "i18n.cookie inválido");
  const domains = (raw.domains ?? []).map((entry, index) => {
    if (typeof entry?.domain !== "string" || !/^[^/:\s]+$/.test(entry.domain)) {
      fail(file, `i18n.domains[${index}].domain precisa ser só o host (sem porta nem caminho)`);
    }
    if (!locales.includes(entry.defaultLocale)) fail(file, `i18n.domains[${index}].defaultLocale não está em i18n.locales`);
    return { domain: entry.domain.toLowerCase(), defaultLocale: entry.defaultLocale };
  });
  return {
    locales,
    defaultLocale: raw.defaultLocale,
    prefixDefault: raw.prefixDefault === true,
    localeDetection: raw.localeDetection !== false,
    cookie,
    param,
    domains,
  };
}

/** O que o navegador e o SSR precisam do i18n (`globalThis.__OXACT_I18N__`). */
export function i18nRuntime(config: ResolvedConfig): string {
  const i18n = config.i18n;
  const value = i18n
    ? {
        locales: i18n.locales,
        defaultLocale: i18n.defaultLocale,
        prefixDefault: i18n.prefixDefault,
        param: i18n.param,
        domains: i18n.domains,
      }
    : null;
  return `globalThis.__OXACT_I18N__ = ${JSON.stringify(value)};`;
}

function stringList(file: string, name: string, list: unknown): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) {
    fail(file, `${name} precisa ser uma lista de textos`);
  }
  return list as string[];
}

/** A config muda a navegação no servidor (o cliente precisa perguntar antes)? */
export function hasRoutingRules(config: ResolvedConfig): boolean {
  return (
    config.redirects.length > 0 ||
    config.rewrites.beforeFiles.length > 0 ||
    config.rewrites.afterFiles.length > 0 ||
    config.rewrites.fallback.length > 0
  );
}
