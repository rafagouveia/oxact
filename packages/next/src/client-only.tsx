"use client";

// `ssr: false` do `next/dynamic`: no servidor e na hidratação sai o
// `fallback`; o conteúdo só depois de montar no navegador.

import { type ReactNode, useSyncExternalStore } from "react";

const subscribe = () => () => {};

export function ClientOnly({ fallback, children }: { fallback: ReactNode; children: ReactNode }) {
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  return <>{mounted ? children : fallback}</>;
}
