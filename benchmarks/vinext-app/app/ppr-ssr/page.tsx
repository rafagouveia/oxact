import { Vitrine } from "../_ppr/vitrine";

// SSR com streaming: o shell sai antes do <Suspense>, mas é renderizado a cada requisição.
export const dynamic = "force-dynamic";

export default function Page() {
  return <Vitrine />;
}
