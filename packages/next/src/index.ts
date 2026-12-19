// `next` (o pacote raiz): só os tipos de metadata.

import type { ResolvedMetadata, Viewport } from "@oxact/router";

export type { Metadata, Viewport } from "@oxact/client";

/** O pai já resolvido (`await parent`). */
export type ResolvingMetadata = Promise<ResolvedMetadata>;
export type ResolvingViewport = Promise<Viewport>;

/** `MetadataRoute.Sitemap`, `.Robots` e `.Manifest`, com os campos que o oxact gera. */
export declare namespace MetadataRoute {
  type Sitemap = {
    url: string;
    lastModified?: string | Date;
    changeFrequency?: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
    priority?: number;
    alternates?: { languages?: Record<string, string> };
    images?: string[];
  }[];
  type Robots = {
    rules:
      | { userAgent?: string | string[]; allow?: string | string[]; disallow?: string | string[]; crawlDelay?: number }
      | { userAgent?: string | string[]; allow?: string | string[]; disallow?: string | string[]; crawlDelay?: number }[];
    sitemap?: string | string[];
    host?: string;
  };
  type Manifest = {
    [key: string]: unknown;
    name?: string;
    short_name?: string;
    start_url?: string;
    display?: string;
    icons?: { src: string; sizes?: string; type?: string; purpose?: string }[];
  };
}

/** Só no `next.config` (que vira `oxact.config.ts`). */
export type NextConfig = Record<string, unknown>;
