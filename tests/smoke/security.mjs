// Smoke test da borda de produção: CSP com nonce (sem bloquear a hidratação
// nem o Suspense), compressão do HTML em streaming, ETag/304 dos estáticos e
// o erro `payload_too_large` em JSON.
// Uso: node tests/smoke/security.mjs <chrome-headless-shell> <url-base>
import { launch, sleep, waitFor } from "./cdp.mjs";

const [chrome, base] = process.argv.slice(2);
const fail = (message) => {
  console.error(`FALHOU: ${message}`);
  page?.close();
  process.exit(1);
};
let page;

// 1. HTML: headers de segurança e o mesmo nonce no header e nos scripts.
const response = await fetch(`${base}/`, { headers: { "accept-encoding": "br" } });
const html = await response.text();
const csp = response.headers.get("content-security-policy") ?? "";
const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
if (!nonce) fail(`sem CSP com nonce: ${csp}`);
if (response.headers.get("x-content-type-options") !== "nosniff") fail("sem nosniff");
if (!response.headers.get("referrer-policy")) fail("sem Referrer-Policy");
if (!response.headers.get("x-frame-options")) fail("sem X-Frame-Options");
if (response.headers.get("content-encoding") !== "br") fail(`HTML sem brotli: ${response.headers.get("content-encoding")}`);
if (!/accept-encoding/i.test(response.headers.get("vary") ?? "")) fail("sem Vary: Accept-Encoding");
const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
if (scripts.length === 0) fail("página sem scripts");
const without = scripts.filter((tag) => !tag.includes(`nonce="${nonce}"`));
if (without.length) fail(`scripts sem o nonce da resposta: ${without.join(" ")}`);

// 2. ETag e 304 num arquivo do cliente.
const asset = /<script[^>]+src="(\/assets\/[^"]+)"/.exec(html)?.[1];
if (!asset) fail("entry do cliente ausente no HTML");
const first = await fetch(`${base}${asset}`);
const etag = first.headers.get("etag");
await first.arrayBuffer();
if (!etag?.startsWith('"')) fail(`estático sem ETag forte: ${etag}`);
const again = await fetch(`${base}${asset}`, { headers: { "if-none-match": etag } });
await again.arrayBuffer();
if (again.status !== 304) fail(`If-None-Match não deu 304: ${again.status}`);

// 3. Payload grande demais: JSON com o código, não o texto do axum.
const big = await fetch(`${base}/_oxact/action/qualquer`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-oxact-action": "1" },
  body: JSON.stringify({ input: "x".repeat(2 * 1024 * 1024) }),
});
const error = await big.json().catch(() => null);
if (big.status !== 413 || error?.error?.code !== "payload_too_large") {
  fail(`413 sem o código: ${big.status} ${JSON.stringify(error)}`);
}

// 4. No navegador, com a CSP valendo: Suspense via streaming e hidratação.
page = await launch(chrome);
await page.navigate(`${base}/`);
const slow = await waitFor(() => page.evaluate("document.getElementById('slow')?.textContent"), { timeout: 5000 });
if (!slow?.includes("streaming")) fail(`Suspense não completou sob a CSP: ${slow}`);
await page.evaluate("document.getElementById('counter').click()");
await sleep(100);
const counter = await page.evaluate("document.getElementById('counter').textContent");
if (counter !== "Cliques: 1") fail(`não hidratou sob a CSP: ${counter}`);
// Navegação no cliente (carrega o chunk da rota e os dados).
await page.evaluate("document.querySelector('a[href=\"/sobre\"]')?.click()");
await waitFor(() => page.evaluate("location.pathname === '/sobre'"), { timeout: 3000 });
await sleep(300);
if (page.violations.length) fail(`a CSP bloqueou algo: ${page.violations.join(" | ")}`);
if (page.errors.length) fail(`erros no console: ${page.errors.join(" | ")}`);

console.log(`OK: CSP com nonce, brotli no HTML, ETag/304 e payload_too_large (${scripts.length} scripts)`);
page.close();
// As conexões keep-alive do fetch seguram o processo vivo.
process.exit(0);
