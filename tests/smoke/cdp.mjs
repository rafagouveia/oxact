// Cliente mínimo do Chrome DevTools Protocol, sem dependências.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";

const portInUse = (port) =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });

// `OXACT_CDP_PORT` troca a porta (para rodar vários testes em paralelo).
export async function launch(chromePath, port = Number(process.env.OXACT_CDP_PORT) || 9333) {
  // Um navegador anterior (do mesmo teste ou do teste de antes) pode ainda estar
  // saindo e segurando a porta: espera ela liberar, senão o novo não sobe nela.
  for (let i = 0; i < 100 && (await portInUse(port)); i++) await sleep(100);
  const profile = mkdtempSync(join(tmpdir(), "oxact-chrome-"));
  const browser = spawn(chromePath, [
    `--remote-debugging-port=${port}`,
    "--headless",
    "--no-sandbox",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profile}`,
    "about:blank",
  ], {
    // Grupo próprio: o `close` derruba o navegador inteiro, mesmo quando o
    // executável é um script que não faz `exec` (ex.: /usr/bin/brave-browser).
    detached: true,
    stdio: "ignore",
  });
  const kill = () => {
    try {
      process.kill(-browser.pid, "SIGTERM");
    } catch {
      browser.kill();
    }
  };

  // O primeiro início do Chrome num runner de CI pode levar vários segundos.
  let target;
  for (let i = 0; i < 300 && !target; i++) {
    await sleep(100);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === "page");
    } catch {}
  }
  if (!target) {
    kill();
    throw new Error("o Chrome não respondeu");
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let seq = 0;
  const pending = new Map();
  const errors = [];
  // Bloqueios da Content-Security-Policy chegam pelo domínio Log, não pelo console.
  const violations = [];
  ws.addEventListener("message", ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error")
      errors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    if (msg.method === "Runtime.exceptionThrown")
      errors.push(msg.params.exceptionDetails.exception?.description ?? "exception");
    if (msg.method === "Log.entryAdded" && /Content Security Policy/i.test(msg.params.entry.text))
      violations.push(msg.params.entry.text);
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) =>
    (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }))
      .result?.result?.value;

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Log.enable");

  return {
    errors,
    violations,
    evaluate,
    send,
    navigate: (url) => send("Page.navigate", { url }),
    close() {
      ws.close();
      kill();
    },
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 5000, interval = 5 } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) return undefined;
    await sleep(interval);
  }
}
