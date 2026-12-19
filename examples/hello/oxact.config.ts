import { defineConfig } from "@oxact/vite";

// Aplicado em Rust, sem rodar JS (ADR-0015).
export default defineConfig({
  redirects: [{ source: "/blog/:slug*", destination: "/docs/:slug*", permanent: true }],
  rewrites: [{ source: "/ajuda", destination: "/sobre" }],
  headers: [{ source: "/api/(.*)", headers: [{ key: "x-exemplo", value: "api" }] }],
  // Fase 12: o otimizador e o orçamento lêem daqui (o plugin pode sobrescrever).
  images: { qualities: [75], formats: ["image/avif", "image/webp"] },
  budgets: { js: 100 * 1024 },
});
