// HMR no modo RSC (ADR-0014), contra o `oxact dev` do examples/rsc:
// - editar um Server Component atualiza a página (Flight de novo) sem
//   recarregar e sem perder o estado dos Client Components;
// - editar um Client Component passa pelo Fast Refresh, com o estado;
// - o SSR reflete as duas mudanças.
// Uso: node tests/smoke/rsc-hmr.mjs <chrome> <url> <pasta do app>
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launch, sleep, waitFor } from "./cdp.mjs";

const [chrome, base, appDir] = process.argv.slice(2);
const serverFile = join(appDir, "app/(site)/page.tsx");
const clientFile = join(appDir, "app/_components/counter.tsx");
const TITLE = "Server Components no oxact";
const LABEL = "cliques: ";
const originals = new Map([
  [serverFile, await readFile(serverFile, "utf8")],
  [clientFile, await readFile(clientFile, "utf8")],
]);
if (!originals.get(serverFile).includes(TITLE)) throw new Error(`"${TITLE}" não está em ${serverFile}`);
if (!originals.get(clientFile).includes(LABEL)) throw new Error(`"${LABEL}" não está em ${clientFile}`);

const page = await launch(chrome);
let failed = false;
const fail = (message) => {
  console.error(`FALHOU: ${message}`);
  failed = true;
};
const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
const times = [];

try {
  await page.navigate(base);
  const hydrated = await waitFor(
    async () => {
      await page.evaluate("document.getElementById('contador')?.click()");
      return (await text("#contador")) === "cliques: 2";
    },
    { timeout: 15000, interval: 200 },
  );
  if (!hydrated) throw new Error("a página não hidratou");
  await page.evaluate("window.__marcador = 1");

  // 1. Server Component: o título muda, o contador continua em 2.
  for (let i = 0; i < 3 && !failed; i++) {
    const marker = `HMR-${i}-${Date.now()}`;
    const t0 = Date.now();
    await writeFile(serverFile, originals.get(serverFile).replace(TITLE, `${TITLE} ${marker}`));
    const ok = await waitFor(async () => (await text("#inicio"))?.includes(marker), { timeout: 8000, interval: 20 });
    if (!ok) {
      fail(`Server Component: a tela não atualizou (${i})`);
      break;
    }
    times.push(Date.now() - t0);
    if ((await text("#contador")) !== "cliques: 2") fail(`estado perdido ao editar o Server Component: ${await text("#contador")}`);
    if ((await page.evaluate("window.__marcador")) !== 1) fail("a página recarregou ao editar o Server Component");
    const html = await (await fetch(base)).text();
    if (!html.includes(marker)) fail("o SSR não refletiu o Server Component editado");
    await sleep(200);
  }

  // 2. Client Component: Fast Refresh com o estado.
  await writeFile(clientFile, originals.get(clientFile).replace(LABEL, "toques: "));
  const refreshed = await waitFor(async () => (await text("#contador")) === "toques: 2", { timeout: 8000, interval: 20 });
  if (!refreshed) fail(`Client Component: Fast Refresh não aplicou com o estado (${await text("#contador")})`);
  if ((await page.evaluate("window.__marcador")) !== 1) fail("a página recarregou ao editar o Client Component");
  const html = await (await fetch(base)).text();
  if (!html.includes("toques: ")) fail("o SSR não refletiu o Client Component editado");

  if (page.errors.length) fail(`erros no console: ${page.errors.join(" | ")}`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  for (const [file, source] of originals) await writeFile(file, source);
  page.close();
}

if (failed) process.exit(1);
const sorted = [...times].sort((a, b) => a - b);
console.log(
  `OK: HMR no modo RSC — Server Component sem recarregar e com estado (mediana ${sorted[Math.floor(sorted.length / 2)]} ms, ${times.join("/")} ms), Fast Refresh no Client Component`,
);
process.exit(0);
