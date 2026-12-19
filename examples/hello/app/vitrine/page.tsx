import { Dynamic, type PageProps, useSession } from "@oxact/client";
import { cacheLife } from "@oxact/server/cache";
import { use } from "react";
import type { Data } from "./page.server";
import { NovaVersao } from "./nova-versao";

export const metadata = { title: "Vitrine" };

export default function VitrinePage({ data }: PageProps<Data>) {
  return (
    <main>
      <h1 id="titulo">Vitrine</h1>
      <p id="versao">shell v{data.versao}</p>
      <p id="destaque">
        destaque: {data.destaque.categoria} (cálculo {data.destaque.calculo})
      </p>
      <Selo nivel={5} />
      <ul id="produtos">
        {data.produtos.map((p) => (
          <li key={p.id}>
            {p.nome}: R$ {p.preco.toFixed(2)}
          </li>
        ))}
      </ul>
      <Dynamic fallback={<p id="saudacao">carregando…</p>}>
        <Saudacao />
      </Dynamic>
      <Dynamic fallback={<p id="carrinho">carrinho…</p>}>
        <Carrinho />
      </Dynamic>
      <NovaVersao />
      <footer id="rodape">rodapé estático</footer>
    </main>
  );
}

function Saudacao() {
  const session = useSession();
  return <p id="saudacao">{session ? `Olá, ${String(session.data.nome ?? session.user)}` : "Olá, visitante"}</p>;
}

// Um buraco lento: no servidor espera 200 ms (um banco remoto, por exemplo).
const lento = new Map<string, Promise<void>>();
function esperar(id: string): Promise<void> {
  let promise = lento.get(id);
  if (!promise) {
    promise = new Promise((resolve) => setTimeout(resolve, 200)).then(() => {
      lento.delete(id);
    });
    lento.set(id, promise);
  }
  return promise;
}

function Carrinho() {
  const session = useSession();
  if (typeof window === "undefined") use(esperar(session?.user ?? "anonimo"));
  return <p id="carrinho">{session ? "3 itens no carrinho" : "carrinho vazio"}</p>;
}

// Componente "use cache": o HTML fica no cache de fragmento, sem sessão.
function Selo({ nivel }: { nivel: number }) {
  "use cache";
  cacheLife("hours");
  return <p id="selo">{"★".repeat(nivel)} avaliação</p>;
}
