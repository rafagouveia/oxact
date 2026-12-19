import type { PageCache } from "@oxact/client";

// ISR de HTML e de Flight, com as mesmas tags.
export const cache: PageCache = { revalidate: 60, tags: ["rsc-demo"] };
