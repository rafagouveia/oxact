import type { PageCache } from "@oxact/client";

// ISR: a página inteira, com o buraco, vem do cache (o mesmo para todos).
export const cache: PageCache = { revalidate: 3600 };
