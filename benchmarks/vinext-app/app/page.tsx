import { BenchPage } from "./bench-page";

// Força SSR a cada requisição, como no oxact (sem cache de página).
export const dynamic = "force-dynamic";

export default function Page() {
  return <BenchPage />;
}
