// Rotas paralelas no servidor: no carregamento da página, cada slot mostra a
// página dele que casa a URL, senão o `default.tsx` (interceptação só existe
// na navegação no cliente). Os loaders dos slots rodam junto com o da rota; na
// navegação, o cliente pede os dados de um slot em `/_oxact/data?slot=`.

import {
  chooseSlots,
  collectSlots,
  matchSlot,
  type Params,
  type ResolvedRoute,
  type ResolvedSlot,
  type RouteModule,
  type RouteTable,
  type ServerModule,
  type ServerRouteModule,
  type SlotDef,
} from "@oxact/router";

type RunLoader = (route: { server?: ServerRouteModule }, params: Params) => Promise<unknown>;

/** Escolhe e carrega os slots da rota já resolvida (o que o SSR renderiza). */
export async function resolveServerSlots(resolved: ResolvedRoute, href: string, runLoader: RunLoader): Promise<void> {
  const route = resolved.match?.route as { levels: ResolvedRoute["levels"] } | undefined;
  if (!route?.levels.some((level) => level.slots)) return;
  const choices = chooseSlots(route.levels as never, href) as unknown as {
    slot: SlotDef<ServerModule>;
    route: { levels: ResolvedRoute["levels"]; page: RouteModule; server?: ServerRouteModule } | null;
    params: Params;
    href: string | null;
  }[];
  const slots: Record<string, ResolvedSlot> = {};
  await Promise.all(
    choices.map(async (choice) => {
      const base = { id: choice.slot.id, name: choice.slot.name, default: choice.slot.default, intercept: false };
      if (!choice.route) {
        slots[choice.slot.id] = { ...base, page: null, levels: [], params: {}, href: null };
        return;
      }
      const data = choice.route.server?.loader ? await runLoader(choice.route, choice.params) : undefined;
      slots[choice.slot.id] = {
        ...base,
        page: choice.route.page,
        levels: choice.route.levels,
        params: choice.params,
        href: choice.href,
        data,
      };
    }),
  );
  resolved.slots = slots;
}

/** Dados dos slots para a hidratação (só os que têm loader). */
export function slotData(resolved: ResolvedRoute): Record<string, unknown> | undefined {
  let out: Record<string, unknown> | undefined;
  for (const [id, slot] of Object.entries(resolved.slots ?? {})) {
    if (slot.data !== undefined) (out ??= {})[id] = slot.data;
  }
  return out;
}

const tables = new WeakMap<object, Map<string, SlotDef<ServerModule>>>();

/**
 * O loader de um slot na navegação no cliente (`/_oxact/data?slot=`). O
 * Rust já aplicou à URL os redirects, o proxy e as policies da rota dela.
 */
export async function runSlotLoader(
  table: RouteTable<ServerModule>,
  id: string,
  url: URL,
  runLoader: RunLoader,
): Promise<{ status: number; data?: unknown }> {
  let slots = tables.get(table);
  if (!slots) {
    slots = collectSlots(table.routes);
    tables.set(table, slots);
  }
  const slot = slots.get(id);
  if (!slot) return { status: 404 };
  const match = matchSlot(slot, url.pathname) ?? matchSlot(slot, url.pathname, true);
  if (!match) return { status: 404 };
  const data = (await runLoader(match.route as { server?: ServerRouteModule }, match.params)) ?? null;
  return { status: 200, data };
}
