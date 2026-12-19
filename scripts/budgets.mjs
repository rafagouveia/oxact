// Orçamento de tamanho do build (ADR-0005), total e por rota. Falha se algo
// passar do limite.
// Uso: node scripts/budgets.mjs <pasta-dist>
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

const dist = process.argv[2] ?? "dist";
const KB = 1024;

const brotli = (buffer) =>
  brotliCompressSync(buffer, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === ".vite" ? [] : files(path);
    return /\.(br|gz)$/.test(entry.name) ? [] : [path];
  });
}

const manifest = JSON.parse(readFileSync(join(dist, "client/.vite/manifest.json"), "utf8"));
const entry = Object.values(manifest).find((chunk) => chunk.isEntry);
const client = files(join(dist, "client"));
const clientJs = client.filter((f) => f.endsWith(".js") || f.endsWith(".css"));

const checks = [
  ["JS inicial do cliente (brotli)", brotli(readFileSync(join(dist, "client", entry.file))), 80 * KB],
  ["JS + CSS do cliente (brotli)", clientJs.reduce((sum, f) => sum + brotli(readFileSync(f)), 0), 150 * KB],
  ["bundle de servidor", statSync(join(dist, "server/entry.js")).size, 1024 * KB],
  ["snapshot do V8", statSync(join(dist, "server/snapshot.bin")).size, 8 * 1024 * KB],
];

// Por rota (Fase 12): JS, CSS, fontes e imagens que cada rota leva, com os
// limites do plugin (`oxact({ budgets })`). Página sem JS conta 0 de JS.
const report = join(dist, "client/.vite/oxact.json");
if (existsSync(report)) {
  const { routes, budgets } = JSON.parse(readFileSync(report, "utf8"));
  const wire = (url) => {
    const file = join(dist, "client", url.slice(1));
    if (!existsSync(file)) return 0;
    return /\.(js|css|svg)$/.test(file) ? brotli(readFileSync(file)) : statSync(file).size;
  };
  const sum = (list) => list.reduce((total, url) => total + wire(url), 0);
  for (const route of routes) {
    const js = route.autoHydrate === false ? 0 : sum(route.js);
    for (const [kind, size, limit] of [
      ["JS", js, budgets.js],
      ["CSS", sum(route.css), budgets.css],
      ["fontes", sum(route.fonts), budgets.fonts],
    ]) {
      checks.push([`${route.path} ${kind}`.slice(0, 32), size, limit]);
    }
  }
}

let failed = false;
for (const [name, size, limit] of checks) {
  const ok = size <= limit;
  failed ||= !ok;
  console.log(`${ok ? "ok  " : "FALHOU"} ${name.padEnd(32)} ${(size / KB).toFixed(1).padStart(8)} KB  (limite ${(limit / KB).toFixed(0)} KB)`);
}
process.exit(failed ? 1 : 0);
