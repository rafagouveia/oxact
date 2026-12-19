import { after } from "@oxact/server/after";
import { cache } from "@oxact/server/cache";

// after() num Server Component async (no render do Flight e do HTML).
export default async function Depois({ data }: { data: { id: string } }) {
  await Promise.resolve();
  after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    cache.set(`depois:render:${data.id}`, true, { ttl: 60 });
  });
  return (
    <main>
      <h1 id="depois">Depois</h1>
      <p>after() agendado para a requisição {data.id}</p>
    </main>
  );
}
