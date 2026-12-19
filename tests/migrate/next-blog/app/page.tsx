import Image from "next/image";
import Link from "next/link";
import { getPosts } from "@/lib/posts";
import capa from "./capa.png";

export const revalidate = 60;

export default async function Home() {
  const posts = await getPosts();
  return (
    <section>
      <h1>Últimos posts</h1>
      <Image src={capa} alt="Capa do blog" priority />
      <Image src="/mar.png" alt="Mar" width={320} height={180} />
      <ul>
        {posts.map((post) => (
          <li key={post.slug}>
            <Link href={`/blog/${post.slug}`}>{post.titulo}</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
