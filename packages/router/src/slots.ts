// Rotas paralelas (`@slot`) e interceptadas (`(.)`, `(..)`, `(...)`).
//
// Cada slot de um layout casa a URL por conta própria:
//
// - carregamento da página (SSR, recarregar, abrir o link direto): a página
//   do slot que casa a URL, senão o `default.tsx`;
// - navegação no cliente: a página que casa; senão, o slot continua com o que
//   mostrava (o estado do React fica); só sem nada anterior vai o `default`;
// - interceptação: na navegação no cliente, uma URL que casa uma rota
//   interceptada de um slot já montado abre dentro do slot, e o resto da
//   página fica como estava. Recarregando, a mesma URL abre a página cheia.
//
// O histórico guarda, por entrada, o que cada slot mostrava (`SlotState`):
// voltar restaura exatamente aquela tela (o modal fecha).

import { matchRoute } from "./match.ts";
import type { Level, Match, Params, SlotDef, SlotRouteDef } from "./types";

/** O que um slot mostra: a URL (caminho e query do navegador) ou `null` (default). */
export type SlotState = Record<string, { href: string; intercept: boolean } | null>;

/** A escolha de um slot para uma renderização. */
export interface SlotChoice<M> {
  slot: SlotDef<M>;
  route: SlotRouteDef<M> | null;
  params: Params;
  href: string | null;
  intercept: boolean;
}

/** Slots dos níveis, de fora para dentro. */
export function slotsOf<M>(levels: Level<M>[]): SlotDef<M>[] {
  const list: SlotDef<M>[] = [];
  for (const level of levels) {
    if (!level.slots) continue;
    for (const slot of Object.values(level.slots)) list.push(slot);
  }
  return list;
}

/** A rota de dentro do slot que casa o caminho (interna, já com o locale). */
export function matchSlot<M>(slot: SlotDef<M>, pathname: string, intercept = false): Match<M> | null {
  const routes = intercept ? slot.intercepts : slot.routes;
  if (routes.length === 0) return null;
  return matchRoute(routes as never, pathname) as Match<M> | null;
}

function pathOf(href: string): string {
  const end = href.search(/[?#]/);
  return end < 0 ? href : href.slice(0, end);
}

/**
 * O que cada slot mostra numa URL.
 *
 * - `previous`: navegação no cliente; o slot sem página para a URL continua
 *   com o que mostrava.
 * - `exact`: restaurar uma entrada do histórico (ou recarregar os dados): cada
 *   slot volta a mostrar o que a entrada guardou.
 *
 * `toInternal` converte o caminho do navegador no da tabela (o locale, ADR do
 * i18n); `href` é o caminho e a query do navegador.
 */
export function chooseSlots<M>(
  levels: Level<M>[],
  href: string,
  options: { previous?: SlotState; exact?: SlotState; toInternal?: (path: string) => string } = {},
): SlotChoice<M>[] {
  const internal = options.toInternal ?? ((path: string) => path);
  const choices: SlotChoice<M>[] = [];
  for (const slot of slotsOf(levels)) {
    const fallback: SlotChoice<M> = { slot, route: null, params: {}, href: null, intercept: false };
    const remembered = options.exact ? options.exact[slot.id] : undefined;
    if (options.exact && remembered !== undefined) {
      if (remembered === null) {
        choices.push(fallback);
        continue;
      }
      const match = matchSlot(slot, internal(pathOf(remembered.href)), remembered.intercept);
      choices.push(
        match
          ? { slot, route: match.route as SlotRouteDef<M>, params: match.params, href: remembered.href, intercept: remembered.intercept }
          : fallback,
      );
      continue;
    }
    const match = matchSlot(slot, internal(pathOf(href)));
    if (match) {
      choices.push({ slot, route: match.route as SlotRouteDef<M>, params: match.params, href, intercept: false });
      continue;
    }
    const previous = options.previous?.[slot.id];
    if (previous) {
      const kept = matchSlot(slot, internal(pathOf(previous.href)), previous.intercept);
      if (kept) {
        choices.push({ slot, route: kept.route as SlotRouteDef<M>, params: kept.params, href: previous.href, intercept: previous.intercept });
        continue;
      }
    }
    choices.push(fallback);
  }
  return choices;
}

/**
 * Interceptação: a primeira rota interceptada, entre os slots já montados
 * (`levels` da tela atual), que casa o destino.
 */
export function findIntercept<M>(levels: Level<M>[], pathname: string): { slot: SlotDef<M>; match: Match<M> } | null {
  for (const slot of slotsOf(levels)) {
    const match = matchSlot(slot, pathname, true);
    if (match) return { slot, match };
  }
  return null;
}

/** Todos os slots da tabela, pelo `id` (o servidor procura o slot de um loader). */
export function collectSlots<M>(routes: { levels: Level<M>[] }[]): Map<string, SlotDef<M>> {
  const map = new Map<string, SlotDef<M>>();
  for (const route of routes) for (const slot of slotsOf(route.levels)) map.set(slot.id, slot);
  return map;
}
