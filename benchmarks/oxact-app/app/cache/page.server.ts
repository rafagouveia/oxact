import type { PageCache } from "@oxact/client";

// Mesma página pesada, servida do cache (ISR).
export const cache: PageCache = { revalidate: 60 };
