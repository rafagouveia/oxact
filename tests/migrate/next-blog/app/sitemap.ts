import type { MetadataRoute } from "next";
import { getSlugs } from "@/lib/posts";

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: "https://blog.exemplo.com/" }, ...getSlugs().map((slug) => ({ url: `https://blog.exemplo.com/blog/${slug}` }))];
}
