import type { Match, Params, RouteDef } from "./types";

/**
 * Encontra a rota da URL. As rotas já chegam ordenadas pelo plugin, da mais
 * específica para a menos específica (estático > dinâmico > catch-all).
 */
export function matchRoute<M>(routes: RouteDef<M>[], pathname: string): Match<M> | null {
  // Caminho sem escapes nem barras repetidas: as rotas estáticas saem de um
  // Map, sem percorrer a lista nem decodificar segmentos.
  if (!pathname.includes("%") && !pathname.includes("//")) {
    const end = pathname.length > 1 && pathname.endsWith("/") ? -1 : undefined;
    const route = staticIndex(routes).get(pathname.slice(1, end));
    if (route) return { route, params: {} };
  }
  return scan(routes, pathname.split("/").filter(Boolean));
}

function scan<M>(routes: RouteDef<M>[], parts: string[]): Match<M> | null {
  for (const route of routes) {
    const params = matchSegments(route, parts);
    if (params) return { route, params };
  }
  return null;
}

const indexes = new WeakMap<object, Map<string, unknown>>();

/**
 * Caminho de cada rota só com segmentos estáticos → a rota que a busca
 * completa devolveria para ele (pode ser outra, mais prioritária: então o
 * caminho fica fora do índice e segue pela busca).
 */
function staticIndex<M>(routes: RouteDef<M>[]): Map<string, RouteDef<M>> {
  let index = indexes.get(routes) as Map<string, RouteDef<M>> | undefined;
  if (index) return index;
  index = new Map();
  for (const route of routes) {
    const parts: string[] = [];
    for (const segment of route.segments) {
      if (segment.type !== "static") break;
      parts.push(segment.value);
    }
    if (parts.length !== route.segments.length) continue;
    if (scan(routes, parts)?.route === route) index.set(parts.join("/"), route);
  }
  indexes.set(routes, index);
  return index;
}

function matchSegments<M>(route: RouteDef<M>, parts: string[]): Params | null {
  const params: Params = {};
  const { segments } = route;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment.type === "catchall") {
      const rest = parts.slice(i).map(decode);
      if (rest.some((part) => part === null)) return null;
      if (rest.length === 0 && !segment.optional) return null;
      params[segment.name] = rest as string[];
      return params;
    }
    const part = parts[i];
    if (part === undefined) return null;
    const value = decode(part);
    if (value === null) return null;
    if (segment.type === "static") {
      if (value !== segment.value) return null;
    } else {
      params[segment.name] = value;
    }
  }
  return parts.length === segments.length ? params : null;
}

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}
