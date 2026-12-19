import { ProxyResponse, type ProxyRequest } from "@oxact/server/proxy";

// Roda no isolate antes do SSR, só nos caminhos do matcher.
export const config = { matcher: ["/sobre", "/midia", "/painel/:path*", "/proxy/:acao"] };

export function proxy(request: ProxyRequest) {
  const { pathname } = request.nextUrl;
  if (pathname.startsWith("/painel") && !request.cookies.has("painel")) {
    return ProxyResponse.redirect(new URL("/conta", request.url));
  }
  if (pathname === "/proxy/resposta") return ProxyResponse.json({ de: "proxy" });
  if (pathname === "/proxy/reescrita") return ProxyResponse.rewrite("/sobre");
  if (pathname === "/proxy/midia") return ProxyResponse.rewrite("/midia?de=proxy");
  return ProxyResponse.next({ headers: { "x-proxy": "1" } });
}
