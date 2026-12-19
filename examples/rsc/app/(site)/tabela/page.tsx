import { Counter } from "../../_components/counter";
import { BenchPage } from "./bench-page";

export const metadata = { title: "Tabela" };

// Página "típica": muito conteúdo de servidor e um pedaço interativo.
export default function Tabela() {
  return (
    <>
      <Counter />
      <BenchPage />
    </>
  );
}
