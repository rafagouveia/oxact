export const metadata = { title: "Estática" };

// Só Server Components (e o layout raiz também): a página sai sem nenhum JS,
// nem o runtime do React no navegador, nem o Flight inline.
export default function Estatica() {
  return (
    <main>
      <h1 id="estatica">Página estática</h1>
      <p>Nenhum "use client" aqui.</p>
    </main>
  );
}
