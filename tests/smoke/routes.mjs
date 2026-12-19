// Navegação no cliente pelas rotas de app/ (examples/hello).
// Uso: node tests/smoke/routes.mjs <chrome-headless> <url-base>
import { launch, waitFor } from "./cdp.mjs";

const [chrome, base] = process.argv.slice(2);
const page = await launch(chrome);
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

const h1 = () => page.evaluate("document.querySelector('h1')?.textContent");
const clickLink = (href) =>
  page.evaluate(`document.querySelector(${JSON.stringify(`a[href="${href}"]`)}).click()`);
const waitH1 = (text) => waitFor(async () => (await h1()) === text, { timeout: 5000, interval: 20 });

try {
  await page.navigate(`${base}/`);
  const hydrated = await waitFor(
    async () => {
      await page.evaluate("document.getElementById('counter')?.click()");
      return (await page.evaluate("document.getElementById('counter')?.textContent")) !== "Cliques: 0";
    },
    { timeout: 10000, interval: 100 },
  );
  check(hydrated, "a página inicial não hidratou");
  await page.evaluate("window.__semReload = true");

  check(
    (await page.evaluate("getComputedStyle(document.querySelector('nav')).display")) === "flex",
    "CSS do layout não aplicado",
  );

  await clickLink("/sobre");
  check(await waitH1("Sobre"), `navegar para /sobre: h1 = ${await h1()}`);
  check((await page.evaluate("location.pathname")) === "/sobre", "URL não mudou para /sobre");
  check(
    await waitFor(async () => (await page.evaluate("document.title")) === "Sobre · oxact"),
    `título errado: ${await page.evaluate("document.title")}`,
  );

  await clickLink("/tarefas");
  check(await waitH1("Tarefas"), "navegar para /tarefas");
  await clickLink("/tarefas/2");
  check(await waitH1("Tarefa 2"), `rota dinâmica: h1 = ${await h1()}`);

  await page.evaluate("history.back()");
  check(await waitH1("Tarefas"), `voltar no histórico: h1 = ${await h1()}`);

  await clickLink("/docs/guia/rotas");
  check(await waitH1("Docs: guia / rotas"), `catch-all: h1 = ${await h1()}`);

  // notFound() na navegação do cliente: mostra o not-found sem recarregar.
  await clickLink("/tarefas");
  check(await waitH1("Tarefas"), "voltar para /tarefas");
  await clickLink("/tarefas/99");
  check(await waitH1("Página não encontrada"), `notFound no cliente: h1 = ${await h1()}`);

  // redirect() na navegação do cliente.
  await clickLink("/sobre");
  check(await waitH1("Sobre"), "navegar para /sobre de novo");
  await page.evaluate("document.querySelector('h1').dataset.antes = '1'");
  await clickLink("/antigo");
  check(
    await waitFor(async () => (await page.evaluate("location.pathname")) === "/sobre" &&
      (await page.evaluate("document.querySelector('h1')?.textContent")) === "Sobre", { timeout: 5000 }),
    `redirect no cliente: ${await page.evaluate("location.pathname")} / ${await h1()}`,
  );

  check((await page.evaluate("window.__semReload")) === true, "houve reload completo da página");
  const errors = page.errors.filter((e) => !e.includes("Failed to load resource"));
  check(errors.length === 0, `erros no console: ${errors.join(" | ")}`);
} finally {
  page.close();
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: navegação no cliente (links, histórico, dinâmicas, catch-all, notFound, redirect, CSS, título)");
