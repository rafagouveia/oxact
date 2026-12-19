import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  // O `next dev` escreve um AGENTS.md no app quando roda dentro de um agente.
  agentRules: false,
  // benchmarks/dev.mjs mede o deploy na forma recomendada para servidor próprio.
  ...(process.env.BENCH_NEXT_STANDALONE ? { output: "standalone" as const } : {}),
};

export default config;
