import { cache } from "@oxact/server/cache";

// O que os after() da página /depois deixaram no cache (smoke test).
export function GET(request: Request) {
  const id = new URL(request.url).searchParams.get("id") ?? "0";
  return Response.json({
    loader: cache.get<boolean>(`depois:loader:${id}`) ?? false,
    render: cache.get<boolean>(`depois:render:${id}`) ?? false,
  });
}
