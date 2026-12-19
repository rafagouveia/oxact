// Smoke test do modo RSC (ADR-0014), contra o examples/rsc.
// Uso: node tests/smoke/rsc.mjs <chrome> <url> [prod|dev]
//
// HTTP: streaming com Suspense, Flight inline com o nonce da CSP, página sem
// "use client" sem nenhum JS, ISR de HTML e de Flight, <Cached>, status de
// loader e de Server Component, e os bloqueios (405/415/400) de Flight vindo
// do cliente. Navegador: hidratação, action JSON, navegação por Flight
// (redirect, 401, not-found em Suspense, error.tsx, loading.tsx) e voltar.
import { launch, sleep, waitFor } from "./cdp.mjs";

const [chrome, base, mode = "prod"] = process.argv.slice(2);
const prod = mode === "prod";
const url = (path) => new URL(path, base).href;
let page;
const fail = (message) => {
  console.error(`FALHOU: ${message}`);
  page?.close();
  process.exit(1);
};
const get = (path, headers = {}) => fetch(url(path), { headers, redirect: "manual" });
const flight = (path) => get(`/_oxact/rsc${path}`, { "x-oxact-rsc": "1" });

// --- HTTP ----------------------------------------------------------------
{
  const response = await get("/");
  const html = await response.text();
  if (response.status !== 200) fail(`/ respondeu ${response.status}`);
  if (!html.includes('id="carregando"') || !html.includes('id="lenta"')) fail("Suspense não veio no mesmo stream");
  if (!html.includes("__rr_flight")) fail("Flight inline ausente");
  const csp = response.headers.get("content-security-policy") ?? "";
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  if (prod && !nonce) fail("CSP com nonce ausente (o exemplo usa csp: strict)");
  if (nonce) {
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    const sem = scripts.filter((tag) => !tag.includes(`nonce="${nonce}"`));
    if (sem.length) fail(`script sem o nonce da CSP: ${sem[0]}`);
  }
}
{
  const html = await (await get("/estatica")).text();
  if (!html.includes('id="estatica"')) fail("/estatica não renderizou");
  if (prod && /type="module"|__rr_flight|modulepreload/.test(html)) fail("/estatica (sem \"use client\") levou JS");
}
for (const [path, status] of [
  ["/artigo/9", 404],
  ["/sinal-shell", 404],
  ["/admin", 401],
  ["/nao-existe", 404],
  ["/quebra", 500],
]) {
  const response = await get(path);
  if (response.status !== status) fail(`${path}: status ${response.status}, esperado ${status}`);
}
{
  const response = await get("/artigo/velho");
  if (response.status !== 307 || response.headers.get("location") !== "/artigo/2") fail("redirect do loader");
  const html = await (await get("/quebra")).text();
  if (!html.includes('id="erro"')) fail("error.tsx não renderizou no 500");
}
{
  const response = await flight("/tabela");
  if (!response.headers.get("content-type")?.startsWith("text/x-component")) fail("Flight sem text/x-component");
  const redirect = await (await flight("/artigo/velho")).json();
  if (redirect.redirect !== "/artigo/2") fail(`redirect na navegação por Flight: ${JSON.stringify(redirect)}`);
  const configRedirect = await (await flight("/velho")).json();
  if (configRedirect.redirect !== "/tabela") fail("redirect da config na navegação por Flight");
  const denied = await flight("/admin");
  if (denied.status !== 401 || !(await denied.text()).includes("sem-sessao")) fail("policy 401 na navegação por Flight");
  const missing = await get("/_oxact/rsc/tabela");
  if (missing.status !== 400) fail(`Flight sem o header do router: ${missing.status}`);
}
{
  const dynamic = await get("/dinamica");
  if (!(dynamic.headers.get("cache-control") ?? "").includes("no-store")) fail("headers() num Server Component não deixou a página dinâmica");
}
if (prod) {
  await get("/cache");
  const html = await get("/cache");
  if (html.headers.get("x-oxact-cache") !== "HIT") fail(`ISR de HTML: ${html.headers.get("x-oxact-cache")}`);
  await flight("/cache");
  const cached = await flight("/cache");
  if (cached.headers.get("x-oxact-cache") !== "HIT") fail("ISR de Flight");
  const first = await (await get("/fragmento")).text();
  const second = await (await get("/fragmento")).text();
  const count = (text) => /renderizado (?:<!-- -->)?(\d+)/.exec(text)?.[1];
  if (!count(first) || count(first) !== count(second)) fail(`<Cached> não guardou: ${count(first)} / ${count(second)}`);
}
// Segurança: o servidor nunca recebe Flight do navegador.
{
  const body = '0:["$@1",["$F2"]]';
  const page405 = await fetch(url("/"), { method: "POST", headers: { "content-type": "text/x-component" }, body });
  if (page405.status !== 405) fail(`POST de Flight numa página: ${page405.status}`);
  const flight405 = await fetch(url("/_oxact/rsc/tabela"), {
    method: "POST",
    headers: { "content-type": "text/x-component", "x-oxact-rsc": "1" },
    body,
  });
  if (flight405.status !== 405) fail(`POST em /_oxact/rsc: ${flight405.status}`);
  const action = (type, data) =>
    fetch(url("/_oxact/action/qualquer"), {
      method: "POST",
      headers: { "content-type": type, "x-oxact-action": "1", "sec-fetch-site": "same-origin" },
      body: data,
    });
  const component = await action("text/x-component", body);
  if (component.status !== 415) fail(`action com Flight: ${component.status}`);
  // Formulário numa página: só com o `$ACTION_ID_` de uma action conhecida
  // (forms.rs). Formulário sem ele, ou com o `$ACTION_REF_` do Flight: 405.
  const pagePost = (type, data) =>
    fetch(url("/tabela"), { method: "POST", headers: { "content-type": type, "sec-fetch-site": "same-origin" }, body: data, redirect: "manual" });
  const ref = await pagePost("multipart/form-data; boundary=x", '--x\r\ncontent-disposition: form-data; name="$ACTION_REF_1"\r\n\r\n\r\n--x--');
  if (ref.status !== 405) fail(`formulário com $ACTION_REF_ numa página: ${ref.status}`);
  const plain = await pagePost("application/x-www-form-urlencoded", "texto=oi");
  if (plain.status !== 405) fail(`formulário sem $ACTION_ID_ numa página: ${plain.status}`);
  const unknown = await pagePost("application/x-www-form-urlencoded", "%24ACTION_ID_naoexiste=&texto=oi");
  if (unknown.status !== 404) fail(`formulário com action desconhecida: ${unknown.status}`);
}

// --- Navegador -----------------------------------------------------------
page = await launch(chrome);
const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
const until = async (what, fn, timeout = 8000) => {
  const value = await waitFor(fn, { timeout });
  if (!value) fail(what);
  return value;
};
const click = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const clickLink = (label) =>
  page.evaluate(`[...document.querySelectorAll('nav a')].find((a) => a.textContent === ${JSON.stringify(label)}).click()`);

await page.navigate(url("/"));
await until("o Client Component não hidratou", () =>
  page.evaluate(
    "(() => { const b = document.getElementById('contador'); return b && Object.keys(b).some((k) => k.startsWith('__reactProps')); })()",
  ),
);
// Em dev o React pode ainda estar terminando a hidratação (ou o HMR conectando)
// quando o __reactProps aparece, e o primeiro clique se perde: repete o clique
// enquanto o contador não sai do valor inicial.
const inicial = await text("#contador");
await until("o contador não respondeu", async () => {
  const value = await text("#contador");
  if (value === inicial) await click("#contador");
  return value === "cliques: 2";
});
// Um prefetch de antes da mutação não pode fornecer o próximo Flight.
const tableFlights = () => page.evaluate(
  "performance.getEntriesByType('resource').filter(r => new URL(r.name).pathname === '/_oxact/rsc/tabela').length",
);
if (prod) {
  await page.evaluate(`document.querySelector('nav a[href="/tabela"]').focus()`);
  await until("prefetch da tabela", async () => (await tableFlights()) > 0);
}
await click("#curtir");
await until("a action JSON não respondeu", async () => /^curtidas: [1-9]\d*$/.test((await text("#curtir")) ?? ""));

await page.evaluate("window.__marcador = 1");
await clickLink("Tabela");
await until("navegação por Flight até /tabela", async () => (await page.evaluate("location.pathname")) === "/tabela" && (await text("h1")) === "Benchmark de SSR");
if ((await page.evaluate("window.__marcador")) !== 1) fail("a página recarregou na navegação");
if (prod) await until("Flight fresco depois da action", async () => (await tableFlights()) >= 2);
await until("título da /tabela", async () => (await page.evaluate("document.title")) === "Tabela · RSC");

await clickLink("Artigo");
await until("loader + params num Client Component", async () => (await text("#params")) === '/artigo/1 {"id":"1"}');
if ((await page.evaluate("document.title")) !== "Primeiro artigo · RSC") fail("generateMetadata na navegação");

await page.evaluate("history.back()");
await until("voltar", async () => (await page.evaluate("location.pathname")) === "/tabela");

await clickLink("Admin");
await until("401 na navegação por Flight", async () => (await text("#sem-sessao")) === "Entre para continuar");
if ((await page.evaluate("window.__marcador")) !== 1) fail("o 401 recarregou a página");

// A página especial usa só o layout raiz (sem o menu): volta para a anterior.
await page.evaluate("history.back()");
await until("voltar depois do 401", async () => (await page.evaluate("location.pathname")) === "/tabela" && (await text("nav")) !== null);
await clickLink("Lenta");
await until("loading.tsx + página lenta", async () => (await text("#lenta-pronta")) === "Chegou");

await clickLink("Artigo antigo");
await until("redirect do loader na navegação", async () => (await page.evaluate("location.pathname")) === "/artigo/2");
if ((await page.evaluate("window.__marcador")) !== 1) fail("o redirect recarregou a página");

await clickLink("Quebra");
await until("error.tsx na navegação", async () => (await text("#erro")) === "Algo deu errado");

await page.navigate(url("/sinal"));
await until("notFound() dentro de Suspense mostra o not-found", async () => (await text("#nao-encontrada")) === "Página não encontrada");

await page.navigate(url("/midia"));
await until("<Image> num Server Component", () =>
  page.evaluate("(() => { const i = document.getElementById('hero'); return i && i.complete && i.naturalWidth > 0 && i.srcset.includes('/_oxact/image'); })()"),
);
await until("placeholder do <Image> saiu (Client Component)", () =>
  page.evaluate("document.getElementById('hero').style.backgroundImage === ''"),
);
const font = await page.evaluate("getComputedStyle(document.getElementById('titulo')).fontFamily");
if (!font.includes("RR_Teste")) fail(`fonte num Server Component: ${font}`);
await until("o @font-face da fonte carregou", () =>
  page.evaluate("document.fonts.ready.then(() => [...document.fonts].some((f) => f.family.includes('RR_Teste') && f.status === 'loaded'))"),
);

await page.navigate(url("/filtro"));
await until("o componente do app chamado RouteBoundary não hidratou", async () => {
  if ((await text('[role="status"]')) === "1 de 3") return true;
  await page.evaluate(`(() => {
    const input = document.getElementById("filtro");
    if (!input || !Object.keys(input).some(key => key.startsWith("__reactProps"))) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "uva");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  return false;
});
await click("main button");
await until("limpar filtro", async () => (await text('[role="status"]')) === "3 de 3");

await page.navigate(url("/estatica"));
await sleep(300);
const js = await page.evaluate("performance.getEntriesByType('resource').filter((r) => /\\.js$/.test(r.name)).length");
if (prod && js !== 0) fail(`/estatica baixou ${js} arquivo(s) JS`);

// O erro de /quebra é esperado (em dev com o texto; em produção, o React #441 com o digest).
const errors = page.errors.filter((e) => !/quebrou de propósito|React error #441|status of 40[14]|status of 500/.test(e));
if (errors.length) fail(`erros no console: ${errors.join(" | ")}`);
console.log(`OK: RSC (${mode}) — streaming, nonce, sem JS sem "use client", ISR, <Cached>, 405/415, hidratação, action, navegação por Flight (redirect, 401, loading, error), not-found em Suspense, <Image> e fontes`);
page.close();
process.exit(0);
