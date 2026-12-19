import { Cached } from "@oxact/client";
import { BenchPage } from "../bench-page";

// Mesma página pesada, com a tabela em cache de fragmento: a página continua
// sendo renderizada a cada requisição (poderia ter sessão), a tabela não.
export default function Page() {
  return (
    <Cached id="bench:tabela" ttl={60}>
      <BenchPage />
    </Cached>
  );
}
