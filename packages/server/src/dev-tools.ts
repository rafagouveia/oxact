// O que o MCP do `oxact dev` mostra sobre as rotas (`list_routes`).

import { i18nConfig, type RouteDef, type RoutePolicy, type RouteTable, type ServerModule, slotsOf } from "@oxact/router";
import { pageCache } from "./static";

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

function policies(route: RouteDef<ServerModule>): RoutePolicy[] {
  const list: RoutePolicy[] = [];
  for (const level of route.levels) if (level.layout?.policy) list.push(level.layout.policy);
  const own = route.server?.policy ?? route.handler?.policy;
  if (own) list.push(own);
  return list;
}

/** Rotas paralelas da rota: cada slot com as páginas e as interceptações dele. */
function slots(route: RouteDef<ServerModule>) {
  return slotsOf(route.levels).map((slot) => ({
    id: slot.id,
    prop: slot.name,
    routes: slot.routes.map((r) => r.path),
    intercepts: slot.intercepts.map((r) => r.path),
  }));
}

export function devRoutes(table: RouteTable<ServerModule>) {
  return {
    proxy: Boolean(table.proxy),
    i18n: i18nConfig(),
    routes: table.routes.map((route) => {
      const kind = route.kind ?? "page";
      const base = { path: route.path, kind, files: route.files, policies: policies(route) };
      if (kind !== "page") {
        const handler = (route.handler ?? {}) as Record<string, unknown>;
        return {
          ...base,
          methods: METHODS.filter((m) => typeof handler[m] === "function"),
          bodyLimit: route.handler?.bodyLimit ?? null,
          rateLimit: route.handler?.rateLimit ?? null,
          csrf: route.handler?.csrf ?? false,
          dynamic: route.handler?.dynamic ?? "auto",
        };
      }
      const server = route.server;
      return {
        ...base,
        loader: Boolean(server?.loader),
        cache: pageCache(server) ?? null,
        ssg: {
          generateStaticParams: typeof server?.generateStaticParams === "function",
          dynamicParams: server?.dynamicParams ?? true,
          dynamic: server?.dynamic ?? "auto",
        },
        hydrate: server?.hydrate ?? "auto",
        metadata: Boolean(server?.metadata || server?.generateMetadata),
        slots: slots(route),
      };
    }),
  };
}
