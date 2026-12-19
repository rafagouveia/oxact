import { GUIAS } from "../_conteudo";

// SSG: o build pré-renderiza estas URLs; o HTML vai no executável e o
// primeiro acesso já sai do cache.
export function generateStaticParams() {
  return Object.keys(GUIAS).map((slug) => ({ slug }));
}

// Fora da lista: 404, sem rodar o loader.
export const dynamicParams = false;

export function loader({ params }: { params: { slug: string } }) {
  return { ...GUIAS[params.slug], geradoEm: new Date().toISOString() };
}

export type Data = ReturnType<typeof loader>;
