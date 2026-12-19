// Restart sem downtime (Fase 15): com carga contínua (keep-alive e conexões
// novas), uma instância nova assume os sockets da antiga com `--handoff`, duas
// vezes (HTTP na thread dos isolates → compartilhado → na thread de novo).
// Nenhuma requisição pode falhar; a antiga sai sozinha; o WebSocket aberto
// recebe 1001 e reconecta na nova; uma sessão revogada continua revogada.
// Uso: node tests/smoke/handoff.mjs <oxact> [porta] [segundos-de-carga-por-fase]
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, portArg = "3850", phaseArg = "3"] = process.argv.slice(2);
if (!binary) {
  console.error("uso: node tests/smoke/handoff.mjs <oxact> [porta] [segundos]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "../..");
const app = mkdtempSync(join(tmpdir(), "rr-handoff-"));
const port = Number(portArg);
const phase = Number(phaseArg) * 1000;
const base = `http://127.0.0.1:${port}`;
const control = join(app, "handoff.sock");
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const link = (name) => `link:${join(repo, "packages", name)}`;

const files = {
  "package.json": JSON.stringify({
    name: "handoff-smoke",
    private: true,
    type: "module",
    dependencies: {
      "@oxact/client": link("client"),
      "@oxact/router": link("router"),
      "@oxact/server": link("server"),
      react: "19.3.1",
      "react-dom": "19.3.1",
      zod: "4.6.7",
    },
    devDependencies: { "@oxact/vite": link("vite"), "@vitejs/plugin-react": "6.3.0", vite: "8.3.8" },
  }),
  "vite.config.ts": [
    'import { oxact } from "@oxact/vite";',
    'import react from "@vitejs/plugin-react";',
    'import { defineConfig } from "vite";',
    "export default defineConfig({ plugins: [react(), oxact()] });",
  ].join("\n"),
  "app/layout.tsx": [
    "export default function Layout({ children }: { children: React.ReactNode }) {",
    '  return <html lang="pt-BR"><head><meta charSet="utf-8" /></head><body>{children}</body></html>;',
    "}",
  ].join("\n"),
  "app/page.tsx": [
    'import { entrar, sairDeTodos } from "./auth";',
    "export const actions = [entrar, sairDeTodos];",
    'export default function Home() { return <main><h1>Olá</h1>{Array.from({ length: 30 }, (_, i) => <p key={i}>linha {i}</p>)}</main>; }',
  ].join("\n"),
  // Uma resposta que demora: tem que terminar mesmo com a instância saindo.
  "app/api/lento/route.ts": [
    "export async function GET() {",
    "  await new Promise((r) => setTimeout(r, 400));",
    '  return Response.json({ ok: true });',
    "}",
  ].join("\n"),
  "app/api/eco/route.ts": "export function GET(request: Request) { return new Response(new URL(request.url).search); }\n",
  "app/api/ws/route.ts": [
    'import { defineWebSocket } from "@oxact/server/websocket";',
    'export const WEBSOCKET = defineWebSocket({ open(ws) { ws.send("ola"); }, message(ws, m) { ws.send(String(m)); } });',
  ].join("\n"),
  "app/api/privado/route.ts": [
    'export const policy = { type: "authenticated" } as const;',
    'export function GET() { return new Response("dentro"); }',
  ].join("\n"),
  "app/auth.ts": [
    '"use server";',
    'import { action } from "@oxact/server/actions";',
    'import { z } from "zod";',
    'export const entrar = action({ input: z.object({ usuario: z.string() }), policy: "public" }, ({ usuario }, { session }) => { session.signIn(usuario); });',
    'export const sairDeTodos = action({ input: z.object({}), policy: "authenticated" }, (_i, { session }) => { session.revokeAll(); });',
  ].join("\n"),
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(app, file, ".."), { recursive: true });
  writeFileSync(join(app, file), content);
}
const pnpm = process.env.PNPM ?? "pnpm";
const [command, ...prefix] = pnpm.split(" ");
execFileSync(command, [...prefix, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "inherit" });
execFileSync(binary, ["build", "--app", "."], { cwd: app, stdio: "inherit" });

const children = new Set();
function start(mode) {
  const child = spawn(
    binary,
    ["start", "--dist", "dist", "--port", String(port), "--workers", "2", "--http", mode, "--insecure-cookies", "--handoff", "--handoff-socket", control],
    { cwd: app, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RUST_LOG: "info", OXACT_SECRET: "s".repeat(40) } },
  );
  children.add(child);
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (c) => (log += c));
  const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  // Sem as cores do terminal.
  return { child, exited, log: () => log.replace(/\x1b\[[0-9;]*m/g, ""), started: performance.now() };
}

async function waitFor(fn, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
}

// Carga: clientes com keep-alive (o caso difícil) e com conexão nova a cada
// pedido (testa a fila de accept do socket passado adiante).
const stats = { ok: 0, failed: 0, errors: new Map() };
let running = true;
const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 64 });
function request(path, agent) {
  return new Promise((resolveRequest) => {
    const req = http.get({ host: "127.0.0.1", port, path, agent }, (response) => {
      response.resume();
      response.on("end", () => resolveRequest(response.statusCode === 200 ? null : `status ${response.statusCode}`));
      response.on("error", (e) => resolveRequest(e.code ?? e.message));
    });
    req.on("error", (e) => resolveRequest(e.code ?? e.message));
    req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
  });
}
async function client(id, agent) {
  const paths = ["/", "/api/eco?x=1", "/api/lento"];
  let i = 0;
  while (running) {
    const path = paths[i++ % (id % 4 === 0 ? 3 : 2)];
    const error = await request(path, agent);
    if (error) {
      stats.failed++;
      stats.errors.set(error, (stats.errors.get(error) ?? 0) + 1);
    } else stats.ok++;
  }
}

const actionId = (file, name) => createHash("sha256").update(`${file}#${name}`).digest("base64url").slice(0, 16);
async function callAction(name, input, cookie) {
  const response = await fetch(`${base}/_oxact/action/${actionId("app/auth.ts", name)}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-oxact-action": "1", "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ input }),
  });
  const cookieLine = response.headers.getSetCookie().find((c) => c.startsWith("rr_session="));
  await response.arrayBuffer();
  return cookieLine?.split(";")[0];
}

const numbers = [];
const instances = [];
try {
  let current = start("isolates");
  instances.push(current);
  check(await waitFor(async () => (await request("/api/eco", undefined)) === null, 30_000), "a primeira instância não subiu");

  // Uma sessão revogada antes do restart tem que continuar revogada depois.
  const cookie = await callAction("entrar", { usuario: "ana" });
  await callAction("sairDeTodos", {}, cookie);
  const revokedBefore = await fetch(`${base}/api/privado`, { headers: { cookie } });
  check(revokedBefore.status === 401, `revogada antes: ${revokedBefore.status}`);

  const loaders = [];
  for (let i = 0; i < 24; i++) loaders.push(client(i, i % 3 === 0 ? undefined : keepAlive));

  for (const mode of ["shared", "isolates"]) {
    await sleep(phase);
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws`);
    const wsClosed = new Promise((r) => ws.addEventListener("close", (e) => r(e.code)));
    await new Promise((r) => ws.addEventListener("message", r, { once: true }));

    const before = { ...stats };
    const next = start(mode);
    instances.push(next);
    // Do spawn até a nova aceitar nos sockets herdados (sobe do snapshot).
    check(await waitFor(() => /handoff concluído/.test(next.log()), 30_000), `${mode}: a nova não assumiu`);
    const swap = Math.round(performance.now() - next.started);
    // A antiga sai sozinha depois de drenar.
    const old = await Promise.race([current.exited, sleep(30_000).then(() => null)]);
    check(old?.code === 0, `instância antiga não saiu limpa: ${JSON.stringify(old)}`);
    const drained = Math.round(performance.now() - next.started);
    check(/handoff concluído/.test(next.log()), `a nova não registrou o handoff:\n${next.log().slice(-2000)}`);
    check(/drenando esta/.test(current.log()), "a antiga não registrou a drenagem");
    check((await Promise.race([wsClosed, sleep(5000)])) === 1001, "WebSocket aberto não recebeu 1001");
    // Reconecta na nova.
    const again = new WebSocket(`${base.replace("http", "ws")}/api/ws`);
    const hello = await Promise.race([new Promise((r) => again.addEventListener("message", (e) => r(e.data), { once: true })), sleep(3000)]);
    check(hello === "ola", "WebSocket não reconectou na instância nova");
    again.close();
    const revoked = await fetch(`${base}/api/privado`, { headers: { cookie } });
    check(revoked.status === 401, `${mode}: a revogação se perdeu no handoff (${revoked.status})`);
    numbers.push(
      `handoff → ${mode}: a nova assumiu ${swap} ms após o spawn; a antiga drenou e saiu em ${drained} ms; pedidos no meio: ${stats.ok - before.ok} ok, ${stats.failed - before.failed} falhas`,
    );
    current = next;
  }
  await sleep(phase);
  running = false;
  await Promise.all(loaders);
  numbers.push(`total: ${stats.ok} pedidos ok, ${stats.failed} falhas ${JSON.stringify(Object.fromEntries(stats.errors))}`);
  check(stats.failed === 0, `${stats.failed} pedidos falharam: ${JSON.stringify(Object.fromEntries(stats.errors))}`);
  check(stats.ok > 1000, `carga baixa demais: ${stats.ok}`);

  // SIGTERM sem handoff: sai e apaga o socket de controle.
  try {
    process.kill(-current.child.pid, "SIGTERM");
  } catch {}
  const last = await Promise.race([current.exited, sleep(15_000).then(() => null)]);
  check(last?.code === 0, `SIGTERM: ${JSON.stringify(last)}`);
} catch (error) {
  failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  running = false;
  keepAlive.destroy();
  for (const child of children) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
}

for (const line of numbers) console.log(line);
if (failures.length) {
  console.error(`handoff: ${failures.length} falha(s)`);
  for (const failure of failures) console.error(` - ${failure}`);
  for (const instance of instances) console.error(`--- log\n${instance.log().slice(-2500)}`);
  process.exit(1);
}
rmSync(app, { recursive: true, force: true });
console.log("handoff: ok");
