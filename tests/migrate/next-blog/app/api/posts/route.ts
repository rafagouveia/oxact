import { NextResponse, type NextRequest } from "next/server";
import { getPosts } from "@/lib/posts";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get("q") ?? "";
  const posts = (await getPosts()).filter((post) => post.slug.includes(q));
  const response = NextResponse.json({ total: posts.length, slugs: posts.map((post) => post.slug) });
  response.cookies.set("visto", "1", { path: "/" });
  return response;
}
