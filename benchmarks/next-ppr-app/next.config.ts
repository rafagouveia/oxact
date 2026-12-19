import type { NextConfig } from "next";

// PPR do Next 16: com `cacheComponents`, o shell estático sai pré-renderizado
// do build e só o que está atrás de <Suspense> e lê dados da requisição roda.
// App separado porque `cacheComponents` não aceita o `dynamic = "force-dynamic"`
// das páginas do benchmarks/next-app.
const config: NextConfig = {
  poweredByHeader: false,
  agentRules: false,
  cacheComponents: true,
};

export default config;
