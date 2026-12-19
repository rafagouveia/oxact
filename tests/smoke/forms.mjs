// Formulários (examples/hello, /envios): o mesmo <form action={action}> com o
// JavaScript desligado (POST nativo, 303 ou re-render com o estado do
// useActionState) e ligado (caminho JSON/multipart, sem recarregar), upload
// com o tipo checado pelos bytes e o <Form> com navegação GET no cliente.
// Uso: node tests/smoke/forms.mjs <chrome-headless> <url-base>
import { launch, waitFor } from "./cdp.mjs";

const [chrome, base] = process.argv.slice(2);
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

// PNG 1×1 e um "PNG" que na verdade é PDF (o header mente, os bytes não).
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const FAKE = btoa("%PDF-1.4 não é imagem");

async function session(page) {
  const text = (selector) =>
    page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const waitText = (selector, predicate, timeout = 15000) =>
    waitFor(async () => {
      const value = await text(selector);
      return value !== null && predicate(value) ? value : undefined;
    }, { timeout, interval: 20 });
  const loaded = () =>
    waitFor(async () => (await page.evaluate("document.readyState")) === "complete" && (await text("#titulo")), {
      timeout: 15000,
      interval: 20,
    });
  /** Preenche e envia; `file` vira o arquivo do input `foto` (base64). */
  const submit = (form, values, file) =>
    page.evaluate(`(() => {
      const form = document.querySelector(${JSON.stringify(form)});
      for (const [name, value] of Object.entries(${JSON.stringify(values)})) form.elements[name].value = value;
      ${
        file
          ? `const bytes = Uint8Array.from(atob(${JSON.stringify(file.data)}), (c) => c.charCodeAt(0));
             const transfer = new DataTransfer();
             transfer.items.add(new File([bytes], ${JSON.stringify(file.name)}, { type: "image/png" }));
             form.elements.foto.files = transfer.files;`
          : ""
      }
      form.requestSubmit();
    })()`);
  return { text, waitText, loaded, submit };
}

// 1. JavaScript desligado: o navegador envia o formulário de verdade.
{
  const page = await launch(chrome);
  try {
    await page.send("Emulation.setScriptExecutionDisabled", { value: true });
    const { text, waitText, loaded, submit } = await session(page);
    await page.navigate(`${base}/envios`);
    await loaded();
    await new Promise((r) => setTimeout(r, 500));
    const hydrated = await page.evaluate(
      `Object.keys(document.querySelector("#recado") ?? {}).some((k) => k.startsWith("__react"))`,
    );
    check(hydrated === false, "o JavaScript devia estar desligado (a página hidratou)");
    // Validação: a página volta com o erro do useActionState.
    await submit("#recado", { texto: "a" });
    check(await waitText("#recado-erro", (t) => t.length > 0), `sem JS, validação: ${await text("#recado-erro")}`);
    // Sucesso: 303 para o redirect() da action.
    await submit("#recado", { texto: "olá sem js" });
    check(await waitText("#recado-ok", (t) => t === "Recado: olá sem js"), `sem JS, recado: ${await text("#recado-ok")}`);
    check((await page.evaluate("location.search")).includes("recado="), "sem JS: não seguiu o 303");
    // Upload sem JS (multipart): o tipo vem dos bytes.
    await submit("#foto", { legenda: "falsa" }, { name: "x.png", data: FAKE });
    check(await waitText("#foto-erro", (t) => t.includes("tipo")), `sem JS, tipo falso: ${await text("#foto-erro")}`);
    await submit("#foto", { legenda: "pixel" }, { name: "pixel.png", data: PNG });
    check(
      await waitText("#foto-ok", (t) => t.includes("pixel.png") && t.includes("image/png")),
      `sem JS, upload: ${await text("#foto-ok")}`,
    );
    // <Form> sem JS: um GET comum.
    await submit("#busca", { q: "rust" });
    check(await waitText("#busca-ok", (t) => t === "Busca: rust"), `sem JS, <Form>: ${await text("#busca-ok")}`);
  } finally {
    page.close();
  }
}

// 2. JavaScript ligado: o mesmo formulário, pelo caminho das actions.
{
  const page = await launch(chrome);
  try {
    const { text, waitText, loaded, submit } = await session(page);
    await page.navigate(`${base}/envios`);
    await loaded();
    await waitFor(
      () => page.evaluate(`Object.keys(document.querySelector("#recado") ?? {}).some((k) => k.startsWith("__reactProps"))`),
      { timeout: 15000, interval: 50 },
    );
    await page.evaluate("window.__semReload = true");
    await submit("#recado", { texto: "a" });
    check(await waitText("#recado-erro", (t) => t.length > 0), `com JS, validação: ${await text("#recado-erro")}`);
    await submit("#recado", { texto: "olá com js" });
    check(await waitText("#recado-ok", (t) => t === "Recado: olá com js"), `com JS, recado: ${await text("#recado-ok")}`);
    await submit("#foto", { legenda: "falsa" }, { name: "x.png", data: FAKE });
    check(await waitText("#foto-erro", (t) => t.includes("tipo")), `com JS, tipo falso: ${await text("#foto-erro")}`);
    await submit("#foto", { legenda: "pixel" }, { name: "pixel.png", data: PNG });
    check(
      await waitText("#foto-ok", (t) => t.includes("pixel.png") && t.includes("image/png")),
      `com JS, upload: ${await text("#foto-ok")}`,
    );
    await submit("#busca", { q: "react" });
    check(await waitText("#busca-ok", (t) => t === "Busca: react"), `com JS, <Form>: ${await text("#busca-ok")}`);
    check((await page.evaluate("window.__semReload")) === true, "com JS houve reload");
    const errors = page.errors.filter((e) => !e.includes("Failed to load resource"));
    check(errors.length === 0, `erros no console: ${errors.join(" | ")}`);
  } finally {
    page.close();
  }
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: formulários sem JS e com JS (303, estado do useActionState, upload com magic bytes, <Form>)");
