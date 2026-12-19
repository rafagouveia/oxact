// Páginas especiais no navegador (examples/hello): error.tsx vindo do SSR,
// 401/403 da policy no Rust (na carga e na navegação no cliente) e
// generateMetadata na navegação.
// Uso: node tests/smoke/access.mjs <chrome-headless> <url-base>
import { launch, waitFor } from "./cdp.mjs";

const [chrome, base] = process.argv.slice(2);
const page = await launch(chrome);
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const h1 = () => page.evaluate("document.querySelector('h1')?.textContent ?? null");
const waitH1 = (text, timeout = 10000) => waitFor(async () => (await h1()) === text, { timeout, interval: 20 });
const hydrated = (selector = "nav a") =>
  waitFor(
    () =>
      page.evaluate(
        `Object.keys(document.querySelector(${JSON.stringify(selector)}) ?? {}).some((k) => k.startsWith("__reactProps"))`,
      ),
    { timeout: 15000, interval: 50 },
  );
const realErrors = () =>
  page.errors.filter((e) => !e.includes("Failed to load resource") && !e.includes("status of 40") && !e.includes("status of 50"));

try {
  // error.tsx do SSR hidrata sem diferença (mesma árvore no cliente).
  await page.navigate(`${base}/quebra`);
  check(await waitH1("Algo deu errado"), `error.tsx: ${await h1()}`);
  check(await hydrated("main button"), "a página de erro não hidratou");

  // 401 da policy, na carga.
  await page.navigate(`${base}/admin`);
  check(await waitH1("Entre para continuar"), `401: ${await h1()}`);
  check(await hydrated("main a"), "a página 401 não hidratou");
  check((await page.evaluate("document.title")) === "401: Unauthorized · oxact", `título do 401: ${await page.evaluate("document.title")}`);

  // Login (action), depois a policy deixa passar.
  await page.evaluate(`document.querySelector('main a[href="/conta"]').click()`);
  check(await waitH1("Entrar"), `navegar para /conta: ${await h1()}`);
  await hydrated("#login");
  await page.evaluate(`(() => {
    const form = document.querySelector("#login");
    form.elements.usuario.value = "ana";
    form.elements.senha.value = "senha-da-ana";
    form.requestSubmit();
  })()`);
  check(
    await waitFor(async () => (await page.evaluate("document.querySelector('#ola')?.textContent")) === "Olá, Ana", { timeout: 15000 }),
    "login falhou",
  );
  await page.navigate(`${base}/admin`);
  check(await waitH1("Admin"), `admin com sessão: ${await h1()}`);
  await hydrated("main a");
  await page.evaluate("window.__semReload = true");

  // 403 na navegação no cliente: o /_oxact/data responde 403 e o cliente
  // mostra forbidden.tsx sem recarregar.
  await page.evaluate(`document.querySelector('main a[href="/admin/financeiro"]').click()`);
  check(await waitH1("Sem permissão"), `403 no cliente: ${await h1()}`);
  check((await page.evaluate("location.pathname")) === "/admin/financeiro", "URL do 403");
  check((await page.evaluate("window.__semReload")) === true, "o 403 recarregou a página");

  // 403 na carga.
  await page.navigate(`${base}/admin/financeiro`);
  check(await waitH1("Sem permissão"), `403 na carga: ${await h1()}`);
  await hydrated("nav a");

  // generateMetadata na navegação no cliente (vem do /_oxact/data).
  await page.navigate(`${base}/tarefas`);
  check(await waitH1("Tarefas"), "tarefas");
  await hydrated("nav a");
  await page.evaluate(`document.querySelector('a[href="/tarefas/2"]').click()`);
  check(await waitH1("Tarefa 2"), `tarefa 2: ${await h1()}`);
  check(
    await waitFor(async () => (await page.evaluate("document.title")) === "Tarefa 2 · oxact"),
    `título gerado no cliente: ${await page.evaluate("document.title")}`,
  );

  const errors = realErrors();
  check(errors.length === 0, `erros no console: ${errors.join(" | ")}`);
} finally {
  page.close();
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: error.tsx no SSR, 401/403 da policy (carga e navegação), metadata gerada na navegação");
