import { BenchPage } from "../bench-page";

// Mesma página pesada, servida do cache (ISR).
export const revalidate = 60;

export default function Page() {
  return <BenchPage />;
}
