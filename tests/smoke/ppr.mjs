// PPR (ADR-0017) de ponta a ponta no examples/hello: o shell sai do cache do
// Rust e é o mesmo para todos (nunca leva sessão, cookie ou header), o nonce
// da CSP é o de cada resposta, os buracos chegam no mesmo stream e hidratam
// com a sessão, e o revalidateTag refaz o shell.
// Uso: node tests/smoke/ppr.mjs <chrome-headless> <url-base> [prod|dev]
import { launch, waitFor } from "./cdp.mjs";

const [chrome, base, mode = "prod"] = process.argv.slice(2);
const prod = mode === "prod";
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

/**
 * O shell: tudo antes do primeiro byte do resume (o script da sessão ou o
 * primeiro buraco), com o nonce trocado por um marcador.
 */
function shellOf(html) {
  const ends = [html.indexOf('<div hidden id="S:'), html.search(/<script[^>]*>self\.__oxact_session=/)].filter((i) => i >= 0);
  return html.slice(0, Math.min(...ends, html.length)).replace(/nonce="[^"]*"/g, 'nonce="N"');
}

async function get(path, headers = {}) {
  const response = await fetch(`${base}${path}`, { headers });
  // Sem os separadores de texto do React (`<!-- -->`), para comparar texto.
  return { response, html: (await response.text()).replaceAll("<!-- -->", "") };
}

/** Espera o shell entrar no cache (a primeira resposta é o SSR inteiro). */
async function untilShell(path, headers = {}) {
  return waitFor(
    async () => {
      const result = await get(path, headers);
      return result.response.headers.get("x-oxact-ppr") === "resume" ? result : undefined;
    },
    { timeout: 15000, interval: 100 },
  );
}

/** Todo `<script>` leva o nonce do header da CSP desta resposta. */
function checkNonce(what, { response, html }) {
  const csp = response.headers.get("content-security-policy");
  if (!prod) return;
  const nonce = /'nonce-([^']+)'/.exec(csp ?? "")?.[1];
  check(nonce, `${what}: sem CSP com nonce`);
  const scripts = html.match(/<script\b[^>]*>/g) ?? [];
  const bad = scripts.filter((tag) => !tag.includes(`nonce="${nonce}"`));
  check(scripts.length > 0 && bad.length === 0, `${what}: script sem o nonce da resposta: ${bad.join(" ")}`);
}

let page;
try {
  // 1. Anônimo: shell do cache + buracos.
  const anon = await untilShell("/vitrine");
  check(anon, "o shell de /vitrine não entrou no cache");
  if (anon) {
    check(anon.response.headers.get("x-oxact-cache") === (prod ? "HIT" : "DEV"), `estado: ${anon.response.headers.get("x-oxact-cache")}`);
    check(/private/.test(anon.response.headers.get("cache-control") ?? ""), "a resposta com buracos é privada");
    check(anon.html.includes("Olá, visitante") && anon.html.includes("carrinho vazio"), "buracos anônimos");
    check(anon.html.endsWith("</body></html>"), "o documento fecha no fim do resume");
    checkNonce("/vitrine", anon);
    const again = await get("/vitrine");
    if (prod) {
      const n1 = /nonce="([^"]+)"/.exec(anon.html)?.[1];
      const n2 = /nonce="([^"]+)"/.exec(again.html)?.[1];
      check(n1 && n2 && n1 !== n2, "o nonce precisa mudar a cada resposta (o shell é compartilhado)");
    }
  }

  // 2. Cookie e header nunca entram no shell; só no buraco.
  const secret = { cookie: "tema=escuro", "x-eco": "segredo-123" };
  const withRequest = await untilShell("/vitrine/tema", secret);
  const plain = await untilShell("/vitrine/tema");
  check(withRequest && plain, "o shell de /vitrine/tema não entrou no cache");
  if (withRequest && plain) {
    check(withRequest.html.includes("tema escuro, eco segredo-123"), "o buraco lê cookies() e headers() da requisição");
    const shell = shellOf(withRequest.html);
    check(!/escuro|segredo-123/.test(shell), "VAZAMENTO: cookie ou header no shell");
    check(shell === shellOf(plain.html), "o shell muda com a requisição (precisa ser o mesmo para todos)");
    check(plain.html.includes("tema claro, eco -"), "buraco sem cookie");
    checkNonce("/vitrine/tema", withRequest);
  }

  // 3. Com sessão, no navegador: buracos com a sessão, hidratação sem erro,
  // sem violação de CSP.
  page = await launch(chrome);
  const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const waitText = (selector, predicate, timeout = 15000) =>
    waitFor(async () => {
      const value = await text(selector);
      return value !== null && predicate(value) ? value : undefined;
    }, { timeout, interval: 20 });
  const hydrated = (selector) =>
    waitFor(
      () => page.evaluate(`Object.keys(document.querySelector(${JSON.stringify(selector)}) ?? {}).some((k) => k.startsWith("__reactProps"))`),
      { timeout: 15000, interval: 50 },
    );
  await page.navigate(`${base}/conta`);
  await hydrated("#login");
  await page.evaluate(`(() => {
    const form = document.querySelector("#login");
    form.elements.usuario.value = "ana";
    form.elements.senha.value = "senha-da-ana";
    form.requestSubmit();
  })()`);
  check(await waitText("#ola", (t) => t === "Olá, Ana"), "login");

  await page.navigate(`${base}/vitrine`);
  check(await waitText("#saudacao", (t) => t === "Olá, Ana"), `saudação com sessão: ${await text("#saudacao")}`);
  check(await waitText("#carrinho", (t) => t === "3 itens no carrinho"), `carrinho: ${await text("#carrinho")}`);
  check(await waitText("#usuario", (t) => t === "@ana"), `crachá do layout: ${await text("#usuario")}`);
  check(await hydrated("#nova-versao"), "a página não hidratou");
  // A sessão do cliente veio com os buracos: um rerender no cliente mantém.
  check((await text("#saudacao")) === "Olá, Ana", "a hidratação trocou a saudação");

  // O shell com sessão é byte a byte o anônimo.
  const cookies = (await page.send("Network.getAllCookies")).result?.cookies ?? [];
  const session = cookies.find((c) => c.name === "rr_session");
  check(session, "cookie de sessão");
  if (session && anon) {
    const logged = await get("/vitrine", { cookie: `rr_session=${session.value}` });
    check(logged.html.includes("Olá, Ana"), "buraco com a sessão");
    const shell = shellOf(logged.html);
    check(!/Ana|"ana"|@ana/.test(shell), "VAZAMENTO: dado da sessão no shell");
    // O shell anônimo pode ser de uma versão anterior (outro isolate): compara
    // sem o número da versão e sem o cálculo do "use cache".
    const normalize = (s) => s.replace(/shell v\d+/, "v").replace(/cálculo \d+/, "c").replace(/"versao":\d+/, "").replace(/"calculo":\d+/, "");
    check(normalize(shell) === normalize(shellOf(anon.html)), "o shell com sessão difere do anônimo");
  }
  check(page.errors.length === 0, `erros no console: ${page.errors.join(" | ")}`);
  check(page.violations.length === 0, `violações de CSP: ${page.violations.join(" | ")}`);

  // 4. Invalidação: a action chama revalidateTag("vitrine"); o próximo acesso
  // segue o SSR e o shell é refeito.
  if (prod) {
    await page.evaluate('document.querySelector("#nova-versao").click()');
    const miss = await waitFor(
      async () => ((await get("/vitrine")).response.headers.get("x-oxact-cache") === "MISS" ? true : undefined),
      { timeout: 5000, interval: 20 },
    );
    check(miss, "revalidateTag não invalidou o shell");
    check(await untilShell("/vitrine"), "o shell não voltou depois da invalidação");
  }
} finally {
  page?.close();
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log(`OK: PPR (${mode}): shell do cache igual para todos, sem sessão nem cookie, nonce por resposta, buracos com sessão, hidratação${prod ? ", revalidateTag" : ""}`);
