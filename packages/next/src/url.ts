// `href` do `next/link`: string ou o objeto do `url.format` do Node.

export interface UrlObject {
  pathname?: string | null;
  query?: string | Record<string, string | number | boolean | readonly (string | number | boolean)[] | null | undefined> | null;
  search?: string | null;
  hash?: string | null;
  host?: string | null;
  hostname?: string | null;
  protocol?: string | null;
  port?: string | number | null;
}

export type Url = string | UrlObject;

/** `UrlObject` → string, como o `url.format` que o Next usa. */
export function formatUrl(url: Url): string {
  if (typeof url === "string") return url;
  let out = "";
  if (url.protocol || url.host || url.hostname) {
    const protocol = url.protocol ? (url.protocol.endsWith(":") ? url.protocol : `${url.protocol}:`) : "";
    const host = url.host ?? `${url.hostname ?? ""}${url.port ? `:${url.port}` : ""}`;
    out = `${protocol}//${host}`;
  }
  out += url.pathname ?? "";
  let search = url.search ?? "";
  if (!search && url.query) {
    if (typeof url.query === "string") search = url.query;
    else {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(url.query)) {
        if (value === null || value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
      }
      search = params.toString();
    }
  }
  if (search) out += search.startsWith("?") ? search : `?${search}`;
  if (url.hash) out += url.hash.startsWith("#") ? url.hash : `#${url.hash}`;
  return out;
}
