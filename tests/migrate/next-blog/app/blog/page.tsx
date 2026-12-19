import type { Metadata } from "next";
import { getPosts } from "@/lib/posts";
import { Busca } from "./busca";
import { PostCard } from "./post-card";

export const metadata: Metadata = { title: "Posts" };

export default async function Blog({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q } = await searchParams;
  const todos = await getPosts();
  const posts = todos.filter((post) => !q || post.titulo.toLowerCase().includes(q.toLowerCase()));
  return (
    <>
      <h1>Posts</h1>
      <Busca />
      {posts.map((post) => (
        <PostCard key={post.slug} post={post} />
      ))}
      <p id="total">{posts.length} post(s)</p>
    </>
  );
}
