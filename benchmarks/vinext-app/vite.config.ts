import vinext from "vinext";
import { defineConfig } from "vite";

// O vinext lê o next.config.ts (o mesmo do benchmarks/next-app) e acha o app/ sozinho.
export default defineConfig({
  plugins: [vinext()],
});
