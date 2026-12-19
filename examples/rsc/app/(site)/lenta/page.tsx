export const metadata = { title: "Lenta" };

export default async function Lenta() {
  await new Promise((resolve) => setTimeout(resolve, 200));
  return (
    <main>
      <h1 id="lenta-pronta">Chegou</h1>
    </main>
  );
}
