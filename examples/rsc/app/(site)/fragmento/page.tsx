import { Cached } from "@oxact/client";

export const metadata = { title: "Fragmento" };

let renderizacoes = 0;

function Caro() {
  renderizacoes += 1;
  return <p id="fragmento">renderizado {renderizacoes} vez(es)</p>;
}

// <Cached> no modo RSC: só subárvore de servidor, síncrona.
export default function Fragmento() {
  return (
    <main>
      <h1>Fragmento</h1>
      <Cached id="rsc-demo" ttl={60} tags={["rsc-demo"]}>
        <Caro />
      </Cached>
    </main>
  );
}
