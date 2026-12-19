import { after } from "@oxact/server/after";
import { cache } from "@oxact/server/cache";

// after() no loader de uma página RSC: roda depois da resposta.
export async function loader({ searchParams }: { searchParams: URLSearchParams }) {
  const id = searchParams.get("id") ?? "0";
  after(() => cache.set(`depois:loader:${id}`, true, { ttl: 60 }));
  return { id };
}
