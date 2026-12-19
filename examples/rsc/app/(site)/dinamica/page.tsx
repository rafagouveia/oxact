import { headers } from "@oxact/server/headers";

// headers() num Server Component async: a página vira desta requisição.
export default async function Dinamica() {
  await Promise.resolve();
  const agent = (await headers()).get("user-agent") ?? "?";
  return (
    <main>
      <h1 id="dinamica">Dinâmica</h1>
      <p id="agente">{agent.slice(0, 40)}</p>
    </main>
  );
}
