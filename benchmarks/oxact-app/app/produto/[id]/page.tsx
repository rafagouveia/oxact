import type { PageProps } from "@oxact/client";
import { BenchPage } from "../../bench-page";

// Aquecimento pelo tráfego (benchmarks/warm.mjs): muitas URLs com ISR, frias
// depois de um restart.
export default function Produto({ data }: PageProps<{ id: string }>) {
  return (
    <>
      <h1>Produto {data.id}</h1>
      <BenchPage />
    </>
  );
}
