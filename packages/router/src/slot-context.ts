// O que cada slot (`@nome`) do layout mais próximo mostra: a URL, ou `null`
// quando é o `default.tsx`. O layout com slots fornece o valor no SSR e no
// navegador; serve ao `useSelectedLayoutSegment(s)` da camada `next/*`.

import { createContext, useContext } from "react";

export type LayoutSlots = Record<string, string | null>;

export const LayoutSlotsContext = createContext<LayoutSlots | null>(null);

/** Os slots do layout mais próximo (`null` fora de um layout com slots). */
export function useLayoutSlots(): LayoutSlots | null {
  return useContext(LayoutSlotsContext);
}
