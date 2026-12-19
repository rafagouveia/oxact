import { cacheLife, cacheTag } from "@oxact/server/cache";

// PPR (ADR-0017): o shell (vitrine, preços, rodapé) é pré-renderizado uma vez,
// sem sessão nem headers, e sai do cache do Rust no primeiro byte. Só os
// buracos (a saudação e o carrinho) rodam a cada requisição.
export const ppr = true;
// Prazo e tags do shell: `revalidateTag("vitrine")` o refaz.
export const cache = { revalidate: 3600, tags: ["vitrine"] };

let versao = 0;
let calculos = 0;

// "use cache": o resultado fica no cache compartilhado (chave: id da função +
// argumentos); `revalidateTag("vitrine")` também o invalida.
async function destaque(categoria: string): Promise<{ categoria: string; calculo: number }> {
  "use cache";
  cacheLife("minutes");
  cacheTag("vitrine");
  calculos++;
  return { categoria, calculo: calculos };
}

export async function loader() {
  versao++;
  return {
    versao,
    destaque: await destaque("canecas"),
    produtos: [
      { id: 1, nome: "Caneca", preco: 39.9 },
      { id: 2, nome: "Camiseta", preco: 79.9 },
      { id: 3, nome: "Adesivo", preco: 9.9 },
    ],
  };
}

export type Data = Awaited<ReturnType<typeof loader>>;

