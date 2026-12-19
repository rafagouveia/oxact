// Smoke test: cache de fragmento (<Cached>) hidrata e segue interativo.
// Uso: node tests/smoke/fragment.mjs <chrome-headless-shell> <url-base>
import { launch, sleep } from "./cdp.mjs";

const [chrome, base] = process.argv.slice(2);
const fail = (message) => {
  console.error(`FALHOU: ${message}`);
  process.exit(1);
};

// 1ª requisição renderiza e guarda; a 2ª vem do cache. As duas iguais.
const first = await (await fetch(`${base}/sobre`)).text();
const second = await (await fetch(`${base}/sobre`)).text();
const fragment = (html) => /<div data-rr-fragment="sobre:stack"[^>]*>([\s\S]*?)<\/div><!--\/\$-->/.exec(html)?.[1];
if (!fragment(first)) fail("fragmento ausente no HTML");
if (fragment(first) !== fragment(second)) fail("HTML do fragmento mudou entre a 1ª e a 2ª requisição");

const page = await launch(chrome);
await page.navigate(`${base}/sobre`);
await sleep(800);
await page.evaluate("document.querySelector('#fragmento #counter').click()");
await page.evaluate("document.querySelector('#fragmento #counter').click()");
await sleep(100);
const counter = await page.evaluate("document.querySelector('#fragmento #counter').textContent");
if (counter !== "Cliques: 2") fail(`fragmento não hidratou, texto: ${counter}`);
if (page.errors.length) fail(`erros no console (hidratação?): ${page.errors.join(" | ")}`);

// Navegação no cliente até a página: o fragmento é renderizado no navegador.
await page.navigate(`${base}/`);
await sleep(600);
await page.evaluate("document.querySelector('a[href=\"/sobre\"]')?.click()");
await sleep(800);
const items = await page.evaluate("document.querySelectorAll('#fragmento li').length");
if (items !== 4) fail(`fragmento na navegação do cliente: ${items} itens`);
if (page.errors.length) fail(`erros no console: ${page.errors.join(" | ")}`);

console.log(`OK: cache de fragmento (HTML estável, hidratação, navegação no cliente; ${counter})`);
page.close();
