// Server actions de ponta a ponta (examples/hello): policy, validação,
// sessão (login/logout) e cookie HttpOnly.
// Uso: node tests/smoke/actions.mjs <chrome-headless> <url-base>
import { launch, sleep, waitFor } from "./cdp.mjs";

const [chrome, base] = process.argv.slice(2);
const page = await launch(chrome);
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
// Folgado: no dev, a primeira action compila o módulo no Vite (lento num runner frio).
const waitText = (selector, predicate, timeout = 15000) =>
  waitFor(async () => {
    const value = await text(selector);
    return value !== null && predicate(value) ? value : undefined;
  }, { timeout, interval: 20 });
// Espera o React assumir o formulário: ele pode estar num Suspense (loading.tsx)
// que hidrata depois do resto. Antes disso o envio seria o nativo do navegador.
const fill = async (form, values) => {
  await waitFor(
    () => page.evaluate(`Object.keys(document.querySelector(${JSON.stringify(form)}) ?? {}).some((k) => k.startsWith("__reactProps"))`),
    { timeout: 15000, interval: 50 },
  );
  return page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(form)});
    for (const [name, value] of Object.entries(${JSON.stringify(values)})) form.elements[name].value = value;
    form.requestSubmit();
  })()`);
};
const hydrated = () =>
  waitFor(async () => (await page.evaluate("Boolean(document.querySelector('nav a')?.__reactProps$ || Object.keys(document.querySelector('nav a') ?? {}).some(k => k.startsWith('__reactProps')))")), { timeout: 10000, interval: 50 });

try {
  // Sem sessão: a policy "authenticated" barra no Rust.
  await page.navigate(`${base}/tarefas`);
  await hydrated();
  await fill("#nova-tarefa", { titulo: "Escrever testes" });
  check(await waitText("#resultado", (t) => t.includes("entrar")), `criar sem sessão: ${await text("#resultado")}`);

  await page.navigate(`${base}/conta`);
  await hydrated();
  // Validação no Rust (JSON Schema): campos vazios.
  await fill("#login", { usuario: "", senha: "" });
  check(await waitText("#erro", (t) => t.includes("/usuario")), `validação: ${await text("#erro")}`);
  // Senha errada: erro da aplicação (ActionError).
  await fill("#login", { usuario: "ana", senha: "errada" });
  check(await waitText("#erro", (t) => t.includes("inválidos")), `senha errada: ${await text("#erro")}`);
  // Login: a sessão aparece sem recarregar (layout e página).
  await page.evaluate("window.__semReload = true");
  await fill("#login", { usuario: "ana", senha: "senha-da-ana" });
  check(await waitText("#ola", (t) => t === "Olá, Ana"), `login: ${await text("#ola")}`);
  check(await waitText("#usuario", (t) => t === "@ana"), `badge do layout: ${await text("#usuario")}`);
  check(!(await page.evaluate("document.cookie")).includes("rr_session"), "o cookie de sessão precisa ser HttpOnly");

  // Com sessão: criar tarefa funciona e o autor vem da sessão verificada.
  await page.evaluate(`document.querySelector('a[href="/tarefas"]').click()`);
  await waitText("h1", (t) => t === "Tarefas");
  await fill("#nova-tarefa", { titulo: "ab" });
  check(await waitText("#resultado", (t) => t.includes("inválidos")), `título curto: ${await text("#resultado")}`);
  await fill("#nova-tarefa", { titulo: "  Escrever testes  " });
  check(
    await waitText("#resultado", (t) => t === '"Escrever testes" criada por ana'),
    `criar com sessão: ${await text("#resultado")}`,
  );
  // Depois da action, o router recarrega os dados da rota (loader).
  check(
    await waitText("#lista", (t) => t.includes("Escrever testes")),
    `lista não atualizou após a action: ${await text("#lista")}`,
  );
  check((await page.evaluate("window.__semReload")) === true, "houve reload");

  // Recarregar: o SSR já vem com a sessão do cookie.
  await page.navigate(`${base}/conta`);
  await sleep(300);
  check((await text("#ola")) === "Olá, Ana", `SSR com sessão: ${await text("#ola")}`);
  await hydrated();

  // Logout.
  await page.evaluate("document.getElementById('sair').click()");
  check(await waitText("#usuario", (t) => t === "Entrar"), `logout: ${await text("#usuario")}`);
  check(await waitText("h1", (t) => t === "Entrar"), "a página voltou ao formulário");

  const errors = page.errors.filter((e) => !e.includes("Failed to load resource"));
  check(errors.length === 0, `erros no console: ${errors.join(" | ")}`);
} finally {
  page.close();
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: actions (policy, validação no Rust, ActionError, login/logout, cookie HttpOnly, SSR com sessão)");
