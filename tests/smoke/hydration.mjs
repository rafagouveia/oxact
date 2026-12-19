// Smoke test: Suspense via streaming + hidratação.
// Uso: node tests/smoke/hydration.mjs <chrome-headless-shell> <url>
import { launch, sleep } from "./cdp.mjs";

const [chrome, url] = process.argv.slice(2);
const page = await launch(chrome);
const fail = (message) => {
  console.error(`FALHOU: ${message}`);
  page.close();
  process.exit(1);
};

// O id do `useId` vem do HTML do servidor; depois da hidratação o React usa o
// do cliente. Se a forma da árvore diferir, os dois divergem.
const serverHtml = await (await fetch(url)).text();
const serverId = /<input id="([^"]+)" data-testid="name-field"/.exec(serverHtml)?.[1];
if (!serverId) fail("campo com useId ausente no HTML do servidor");

await page.navigate(url);
await sleep(1000);

const clientId = await page.evaluate(
  "(() => { const input = document.querySelector('[data-testid=name-field]'); const key = Object.keys(input).find((k) => k.startsWith('__reactProps')); return input[key]?.id; })()",
);
if (clientId !== serverId) fail(`useId diferente entre servidor (${serverId}) e cliente (${clientId})`);

const slow = await page.evaluate("document.getElementById('slow')?.textContent");
if (!slow?.includes("streaming")) fail(`conteúdo do Suspense ausente: ${slow}`);

await page.evaluate("document.getElementById('counter').click()");
await page.evaluate("document.getElementById('counter').click()");
await sleep(100);
const counter = await page.evaluate("document.getElementById('counter').textContent");
if (counter !== "Cliques: 2") fail(`botão não hidratou, texto: ${counter}`);
if (page.errors.length) fail(`erros no console: ${page.errors.join(" | ")}`);

console.log(`OK: Suspense via streaming + hidratação (${counter}, useId ${serverId})`);
page.close();
