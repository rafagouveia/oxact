import { defineConfig } from "@oxact/vite";

export default defineConfig({
  // React Server Components (ADR-0014): layouts e páginas rodam só no
  // servidor; só o que é "use client" vai ao navegador.
  rsc: true,
  redirects: [{ source: "/velho", destination: "/tabela", permanent: false }],
  server: { csp: "strict" },
});
