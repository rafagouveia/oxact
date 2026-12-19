import type { PageCache } from "@oxact/client";

export const cache: PageCache = { revalidate: 3600 };

export function loader({ params }: { params: { id: string } }) {
  return { id: params.id };
}
