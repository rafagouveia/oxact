import { unstable_cache } from "next/cache";

export interface Post {
  slug: string;
  titulo: string;
  resumo: string;
  corpo: string;
}

const POSTS: Post[] = [
  { slug: "ola-mundo", titulo: "Olá, mundo", resumo: "O primeiro post.", corpo: "Este blog nasceu no Next.js." },
  { slug: "migracao", titulo: "Migração", resumo: "Do Next para o oxact.", corpo: "Um codemod faz quase tudo." },
  { slug: "desempenho", titulo: "Desempenho", resumo: "SSR em Rust.", corpo: "O HTML sai de um binário só." },
];

export const getPosts = unstable_cache(async (): Promise<Post[]> => POSTS, ["posts"], { revalidate: 3600, tags: ["posts"] });

export async function getPost(slug: string): Promise<Post | null> {
  return POSTS.find((post) => post.slug === slug) ?? null;
}

export function getSlugs(): string[] {
  return POSTS.map((post) => post.slug);
}
