import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { i18n } from "./i18n-config";

// O idioma preferido: o cookie NEXT_LOCALE, senão o Accept-Language.
function getLocale(request: NextRequest): string {
  const cookie = request.cookies.get("NEXT_LOCALE")?.value;
  if (cookie && (i18n.locales as readonly string[]).includes(cookie)) return cookie;
  const accepted = (request.headers.get("accept-language") ?? "").split(",").map((part) => part.split(";")[0].trim());
  for (const tag of accepted) {
    const found = i18n.locales.find((locale) => locale === tag || locale.split("-")[0] === tag.split("-")[0]);
    if (found) return found;
  }
  return i18n.defaultLocale;
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname.startsWith("/painel") && !request.cookies.has("sessao")) {
    return NextResponse.redirect(new URL("/entrar", request.url));
  }
  // A seção traduzida: /saudacao → /<locale>/saudacao.
  if (pathname.startsWith("/saudacao")) {
    return NextResponse.redirect(new URL(`/${getLocale(request)}${pathname}`, request.url));
  }
  const response = NextResponse.next();
  response.headers.set("x-middleware", "1");
  return response;
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico).*)"],
};
