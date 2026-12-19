import { cookies, headers } from "@oxact/server/headers";

// Route handler: Request e Response da Web. Método, corpo e rate limit são
// checados no Rust antes deste código rodar.
export const rateLimit = { max: 30, perSeconds: 60 };

export async function GET(request: Request) {
  const visitas = Number((await cookies()).get("visitas")?.value ?? 0) + 1;
  (await cookies()).set("visitas", String(visitas), { maxAge: 3600 });
  return Response.json({
    metodo: request.method,
    busca: new URL(request.url).searchParams.get("q"),
    idioma: (await headers()).get("accept-language"),
    visitas,
  });
}

export async function POST(request: Request) {
  const corpo = (await request.json()) as unknown;
  return Response.json({ recebido: corpo }, { status: 201 });
}
