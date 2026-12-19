export const metadata = { title: "Cache" };

let geracao = 0;

export default function CachePage() {
  geracao += 1;
  return (
    <main>
      <h1 id="cache">Página em cache</h1>
      <p id="geracao">geração {geracao}</p>
    </main>
  );
}
