import Link from "next/link";
import type { Post } from "@/lib/posts";

export function PostCard({ post }: { post: Post }) {
  return (
    <article className="card">
      <h2>
        <Link href={`/blog/${post.slug}`}>{post.titulo}</Link>
      </h2>
      <p>{post.resumo}</p>
    </article>
  );
}
