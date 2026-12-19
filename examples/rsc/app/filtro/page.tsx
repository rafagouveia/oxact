import { RouteBoundary as Filtro } from "./filtro";

export default function Page() {
  return (
    <main>
      <h1>Frutas</h1>
      <Filtro items={["Banana", "Laranja", "Uva"]} />
    </main>
  );
}
