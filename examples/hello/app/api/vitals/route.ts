import { cache } from "@oxact/server/cache";

// Recebe as Core Web Vitals do navegador (useReportWebVitals com endpoint) e
// guarda as últimas no cache do Rust. Num app de verdade, mande para o seu
// analytics ou para o OpenTelemetry: este ler-e-gravar no cache não é
// atômico entre isolates (beacons simultâneos podem se sobrescrever).
export const rateLimit = { max: 120, perSeconds: 60 };
export const bodyLimit = 4 * 1024;

interface Metric {
  id: string;
  name: string;
  value: number;
  rating: string;
  pathname: string;
}

export async function POST(request: Request) {
  const metric = JSON.parse(await request.text()) as Metric;
  const list = cache.get<Metric[]>("vitals") ?? [];
  list.push({ id: metric.id, name: metric.name, value: metric.value, rating: metric.rating, pathname: metric.pathname });
  cache.set("vitals", list.slice(-50), { ttl: 3600 });
  return new Response(null, { status: 204 });
}

export function GET() {
  return Response.json(cache.get<Metric[]>("vitals") ?? []);
}
