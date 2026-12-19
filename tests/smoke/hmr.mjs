// Mede o dev loop (ADR-0004 / ADR-0005): da gravação do arquivo até a tela
// atualizada, com o estado do React preservado, e o SSR refletindo a mudança
// sem reiniciar nada.
// Uso: node tests/smoke/hmr.mjs <chrome-headless-shell> <url> <arquivo.tsx> [iterações]
import { readFile, writeFile } from "node:fs/promises";
import { launch, sleep, waitFor } from "./cdp.mjs";

const [chrome, url, file, iterationsArg = "10"] = process.argv.slice(2);
const iterations = Number(iterationsArg);
// ADR-0005: edição → tela abaixo de 100 ms no p95.
const budgetMs = Number(process.env.HMR_BUDGET_MS ?? 100);
const TITLE = "React renderizado no V8 dentro do Rust";

const original = await readFile(file, "utf8");
if (!original.includes(TITLE)) throw new Error(`"${TITLE}" não está em ${file}`);

const page = await launch(chrome);
let failed = false;
const fail = (message) => {
  console.error(`FALHOU: ${message}`);
  failed = true;
};

try {
  await page.navigate(url);
  // Espera a hidratação: o clique só conta depois que o React assumiu.
  const hydrated = await waitFor(
    async () => {
      await page.evaluate("document.getElementById('counter')?.click()");
      return (await page.evaluate("document.getElementById('counter')?.textContent")) !== "Cliques: 0";
    },
    { timeout: 10000, interval: 100 },
  );
  if (!hydrated) throw new Error("a página não hidratou");
  await page.evaluate("document.getElementById('counter').click()");
  const before = await page.evaluate("document.getElementById('counter').textContent");

  const client = [];
  const ssr = [];
  // i = -1: aquecimento, fora da conta (a primeira edição inclui a
  // compilação inicial do módulo no Vite, que num runner de CI frio é lenta).
  for (let i = -1; i < iterations; i++) {
    const marker = `HMR-${i}-${Date.now()}`;
    await page.evaluate(`(() => {
      window.__hmrAt = null;
      const check = () => {
        if (!window.__hmrAt && document.querySelector('h1')?.textContent.includes(${JSON.stringify(marker)}))
          window.__hmrAt = Date.now();
      };
      new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
    })()`);

    const t0 = Date.now();
    await writeFile(file, original.replace(TITLE, `${TITLE} ${marker}`));

    const at = await waitFor(() => page.evaluate("window.__hmrAt"), { timeout: 5000 });
    if (!at) {
      fail(`iteração ${i}: a tela não atualizou em 5 s`);
      break;
    }
    if (i >= 0) client.push(at - t0);

    const counter = await page.evaluate("document.getElementById('counter').textContent");
    if (counter !== before) fail(`iteração ${i}: estado perdido (${before} → ${counter})`);

    // Tempo até os headers: inclui invalidar e reavaliar o módulo no V8, mas
    // não os 300 ms simulados do Suspense do exemplo.
    const s0 = performance.now();
    const response = await fetch(url);
    if (i >= 0) ssr.push(performance.now() - s0);
    const html = await response.text();
    if (!html.includes(marker)) fail(`iteração ${i}: o SSR não refletiu a mudança`);

    await sleep(150);
  }

  if (page.errors.length) fail(`erros no console: ${page.errors.join(" | ")}`);

  const stats = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    const pick = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
    return `mediana ${pick(0.5).toFixed(0)} ms · p95 ${pick(0.95).toFixed(0)} ms · máx ${s.at(-1).toFixed(0)} ms`;
  };
  if (client.length) {
    console.log(`edição → tela (Fast Refresh): ${stats(client)}  [${client.length} amostras]`);
    console.log(`SSR após a edição (TTFB):     ${stats(ssr)}`);
    console.log(`estado preservado: ${failed ? "não" : `sim (${before})`}`);
    const sorted = [...client].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))];
    if (p95 > budgetMs) fail(`p95 de ${p95} ms acima do orçamento de ${budgetMs} ms`);
  }
} finally {
  await writeFile(file, original);
  page.close();
}
process.exit(failed ? 1 : 0);
