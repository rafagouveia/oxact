// Fase 15 com várias réplicas no mesmo Redis (o `CacheStore` da Fase 14):
// o publish de um tópico numa réplica chega ao WebSocket aberto na outra; a
// sessão revogada numa vale na outra e depois de um restart; cada horário do
// cron roda numa réplica só (`SET NX PX`).
// Uso: node tests/smoke/replicas.mjs <oxact> <redis-url> [porta-base]
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, redisUrl, portBase = "3870"] = process.argv.slice(2);
if (!binary || !redisUrl) {
  console.error("uso: node tests/smoke/replicas.mjs <oxact> <redis-url> [porta-base]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "../..");
const app = mkdtempSync(join(tmpdir(), "rr-replicas-"));
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const link = (name) => `link:${join(repo, "packages", name)}`;
// Um prefixo por execução: execuções antigas no mesmo Redis não interferem.
const prefix = `rr-smoke-${process.pid}`;

const files = {
  "package.json": JSON.stringify({
    name: "replicas-smoke",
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
  "oxact.config.ts": [
    'import { defineConfig } from "@oxact/vite";',
    `export default defineConfig({ cache: { store: "redis", redis: { prefix: ${JSON.stringify(prefix)} } } });`,
  ].join("\n"),
  "app/layout.tsx": "export default function L({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n",
  "app/page.tsx": [
    'import { entrar, sairDeTodos } from "./auth";',
    "export const actions = [entrar, sairDeTodos];",
    "export default function P() { return <p>réplicas</p>; }",
  ].join("\n"),
  "app/api/sala/route.ts": [
    'import { defineWebSocket, publish } from "@oxact/server/websocket";',
    'export async function POST(request: Request) { return Response.json({ local: publish("sala", await request.text()) }); }',
    'export const WEBSOCKET = defineWebSocket({ open(ws) { ws.subscribe("sala"); ws.send("ola"); } });',
  ].join("\n"),
  "app/api/privado/route.ts": [
    'export const policy = { type: "authenticated" } as const;',
    'export function GET() { return new Response("dentro"); }',
  ].join("\n"),
  // A cada segundo, avisa a sala com o horário agendado: duas réplicas
  // rodando o mesmo horário apareceriam como duplicata.
  "app/cron/tique.ts": [
    'import { publish } from "@oxact/server/websocket";',
    'import type { CronContext } from "@oxact/server/cron";',
    'export const schedule = "* * * * * *";',
    "export default function ({ scheduledAt }: CronContext) { publish(\"sala\", `tique:${scheduledAt.getTime()}`); }",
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
const [command, ...prefixArgs] = pnpm.split(" ");
execFileSync(command, [...prefixArgs, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "inherit" });
execFileSync(binary, ["build", "--app", "."], { cwd: app, stdio: "inherit" });

const children = new Set();
function start(port) {
  const child = spawn(binary, ["start", "--dist", "dist", "--port", String(port), "--workers", "2", "--insecure-cookies"], {
    cwd: app,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, RUST_LOG: "info", REDIS_URL: redisUrl, OXACT_SECRET: "r".repeat(40) },
  });
  children.add(child);
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (c) => (log += c));
  const exited = new Promise((r) => child.on("exit", r));
  return {
    log: () => log.replace(/\x1b\[[0-9;]*m/g, ""),
    async stop() {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      await Promise.race([exited, sleep(10_000)]);
      children.delete(child);
    },
  };
}

async function waitUp(base) {
  for (let i = 0; i < 300; i++) {
    try {
      await (await fetch(`${base}/api/privado`)).arrayBuffer();
      return true;
    } catch {
      await sleep(100);
    }
  }
  return false;
}

const actionId = (file, name) => createHash("sha256").update(`${file}#${name}`).digest("base64url").slice(0, 16);
async function callAction(base, name, input, cookie) {
  const response = await fetch(`${base}/_oxact/action/${actionId("app/auth.ts", name)}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-oxact-action": "1", "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ input }),
  });
  await response.arrayBuffer();
  return response.headers.getSetCookie().find((c) => c.startsWith("rr_session="))?.split(";")[0];
}

const [portA, portB] = [Number(portBase), Number(portBase) + 1];
const [baseA, baseB] = [`http://127.0.0.1:${portA}`, `http://127.0.0.1:${portB}`];
const numbers = [];
const servers = [];
try {
  let a = start(portA);
  const b = start(portB);
  servers.push(a, b);
  check((await waitUp(baseA)) && (await waitUp(baseB)), "as réplicas não subiram");
  check(/lista de revogação no cache compartilhado/.test(a.log()), "A sem a lista de revogação no Redis");
  check(/tópicos do WebSocket entre réplicas/.test(a.log()), "A sem tópicos entre réplicas");
  check(/cron: trava no cache compartilhado/.test(a.log()), "A sem a trava do cron no Redis");

  // WebSocket em A; publish por um route handler em B.
  const ws = new WebSocket(`ws://127.0.0.1:${portA}/api/sala`);
  const received = [];
  ws.addEventListener("message", (e) => received.push(String(e.data)));
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  const started = Date.now();
  await sleep(300);
  const published = await (await fetch(`${baseB}/api/sala`, { method: "POST", body: "de B" })).json();
  check(published.local === 0, `B não tem conexões locais: ${JSON.stringify(published)}`);
  for (let i = 0; i < 50 && !received.includes("de B"); i++) await sleep(20);
  check(received.includes("de B"), `o publish de B não chegou em A: ${JSON.stringify(received.slice(0, 5))}`);

  // Revogação: login em A, revokeAll em B; vale em A e depois de reiniciar A.
  const cookie = await callAction(baseA, "entrar", { usuario: "ana" });
  check((await fetch(`${baseA}/api/privado`, { headers: { cookie } })).status === 200, "sessão nova não vale em A");
  check((await fetch(`${baseB}/api/privado`, { headers: { cookie } })).status === 200, "sessão de A não vale em B");
  await callAction(baseB, "sairDeTodos", {}, cookie);
  let revokedInA = false;
  for (let i = 0; i < 50 && !revokedInA; i++) {
    revokedInA = (await fetch(`${baseA}/api/privado`, { headers: { cookie } })).status === 401;
    if (!revokedInA) await sleep(20);
  }
  check(revokedInA, "o revokeAll de B não chegou em A");

  // Cron: ~6 s com as duas réplicas; nenhum horário duplicado.
  await sleep(Math.max(0, 6000 - (Date.now() - started)));
  const ticks = received.filter((m) => m.startsWith("tique:"));
  const unique = new Set(ticks);
  check(ticks.length >= 4, `poucos tiques: ${ticks.length}`);
  check(unique.size === ticks.length, `horário rodou em duas réplicas: ${ticks.join(" ")}`);
  const ranA = (a.log().match(/cron: concluída/g) ?? []).length;
  const ranB = (b.log().match(/cron: concluída/g) ?? []).length;
  numbers.push(`cron em ~6 s: ${ticks.length} horários, ${unique.size} distintos (A rodou ${ranA}, B rodou ${ranB})`);
  ws.close();

  // Restart de A (sem handoff): a revogação continua, lida do Redis.
  await a.stop();
  a = start(portA);
  servers.push(a);
  check(await waitUp(baseA), "A não voltou");
  check((await fetch(`${baseA}/api/privado`, { headers: { cookie } })).status === 401, "a revogação se perdeu no restart");
  const fresh = await callAction(baseA, "entrar", { usuario: "ana" });
  check((await fetch(`${baseB}/api/privado`, { headers: { cookie: fresh } })).status === 200, "login depois do revokeAll não vale");
  await a.stop();
  await b.stop();
} catch (error) {
  failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  for (const child of children) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
}

for (const line of numbers) console.log(line);
if (failures.length) {
  console.error(`replicas: ${failures.length} falha(s)`);
  for (const failure of failures) console.error(` - ${failure}`);
  for (const server of servers) console.error(`--- log\n${server.log().slice(-2500)}`);
  process.exit(1);
}
rmSync(app, { recursive: true, force: true });
console.log("replicas: ok");
