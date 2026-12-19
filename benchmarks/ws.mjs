// WebSocket (Fase 15): conexões paradas por isolate (memória e tempo de
// abertura), eco por isolate (mensagens/s) e fan-out de um tópico.
// Um isolate (--workers 1). O cliente é o WebSocket do Node: com eco, ele
// costuma ser o gargalo antes do servidor (veja a CPU do servidor na saída).
// SSE: um route handler que devolve um ReadableStream de eventos de 64 bytes
// (16 a cada 1 ms por cliente, num setInterval) para 64 clientes, o máximo
// de streams abertos por isolate (veja SSE_CLIENTS).
// Só o oxact: não há comparação com Next ou Vinext aqui.
// Uso: node benchmarks/ws.mjs <oxact> [porta] [conexões-paradas] [segundos]
// Saída: as linhas no terminal e benchmarks/results/ws.json (lido por report.mjs).
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, portArg = "3860", idleArg = "10000", secondsArg = "5"] = process.argv.slice(2);
if (!binary) {
  console.error("uso: node benchmarks/ws.mjs <oxact> [porta] [conexões-paradas] [segundos]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "..");
const app = mkdtempSync(join(tmpdir(), "rr-ws-bench-"));
const port = Number(portArg);
const url = `ws://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const link = (name) => `link:${join(repo, "packages", name)}`;

const files = {
  "package.json": JSON.stringify({
    name: "ws-bench",
    private: true,
    type: "module",
    dependencies: {
      "@oxact/client": link("client"),
      "@oxact/router": link("router"),
      "@oxact/server": link("server"),
      react: "19.3.1",
      "react-dom": "19.3.1",
    },
    devDependencies: { "@oxact/vite": link("vite"), "@vitejs/plugin-react": "6.3.0", vite: "8.3.8" },
  }),
  "vite.config.ts": [
    'import { oxact } from "@oxact/vite";',
    'import react from "@vitejs/plugin-react";',
    'import { defineConfig } from "vite";',
    "export default defineConfig({ plugins: [react(), oxact()] });",
  ].join("\n"),
  "app/layout.tsx": "export default function L({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n",
  "app/page.tsx": "export default function P() { return <p>ws</p>; }\n",
  "app/api/eco/route.ts": [
    'import { defineWebSocket } from "@oxact/server/websocket";',
    "export const WEBSOCKET = defineWebSocket({",
    "  messageRateLimit: false, maxConnectionsPerIp: 1_000_000, maxConnections: 1_000_000,",
    '  open(ws) { ws.subscribe("todos"); },',
    "  message(ws, m) { ws.send(m); },",
    "});",
  ].join("\n"),
  "app/api/sse/route.ts": [
    "export const maxDuration = 600;",
    "const event = new TextEncoder().encode(`data: ${'x'.repeat(56)}\\n\\n`);",
    "export function GET() {",
    // 16 eventos a cada 1 ms por cliente (um timer, como um servidor que empurra
    // atualizações). Um pull que enfileira sem esperar nada monopolizou o
    // isolate num teste: o servidor parou de atender o resto.
    "  let timer;",
    "  const stream = new ReadableStream({",
    "    start(c) { timer = setInterval(() => { for (let i = 0; i < 16; i++) c.enqueue(event); }, 1); },",
    "    cancel() { clearInterval(timer); },",
    "  });",
    '  return new Response(stream, { headers: { "content-type": "text/event-stream" } });',
    "}",
  ].join("\n"),
  "app/api/sala/route.ts": [
    'import { defineWebSocket } from "@oxact/server/websocket";',
    "export const WEBSOCKET = defineWebSocket({",
    "  messageRateLimit: false, maxConnectionsPerIp: 1_000_000, maxConnections: 1_000_000, backpressureLimit: 64 * 1024 * 1024,",
    '  open(ws) { ws.subscribe("sala"); },',
    '  message(ws, m) { ws.publish("sala", m); },',
    "});",
  ].join("\n"),
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(app, file, ".."), { recursive: true });
  writeFileSync(join(app, file), content);
}
const pnpm = process.env.PNPM ?? "pnpm";
const [command, ...prefix] = pnpm.split(" ");
execFileSync(command, [...prefix, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "ignore" });
execFileSync(binary, ["build", "--app", "."], { cwd: app, stdio: "ignore" });

const server = spawn(binary, ["start", "--dist", "dist", "--port", String(port), "--workers", "1", "--http", "isolates"], {
  cwd: app,
  detached: true,
  stdio: "ignore",
  env: { ...process.env, RUST_LOG: "warn" },
});
const kill = () => {
  try {
    process.kill(-server.pid, "SIGKILL");
  } catch {}
};
process.on("exit", kill);

const status = () => readFileSync(`/proc/${server.pid}/status`, "utf8");
const rssKiB = () => Number(/VmRSS:\s+(\d+)/.exec(status())?.[1] ?? 0);
const cpuTicks = () => {
  const fields = readFileSync(`/proc/${server.pid}/stat`, "utf8").split(") ")[1].split(" ");
  return Number(fields[11]) + Number(fields[12]);
};

function open(path) {
  return new Promise((resolveOpen, reject) => {
    const ws = new WebSocket(`${url}${path}`);
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => resolveOpen(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("não abriu")), { once: true });
  });
}

for (let i = 0; i < 300; i++) {
  try {
    await (await fetch(`http://127.0.0.1:${port}/`)).arrayBuffer();
    break;
  } catch {
    await sleep(100);
  }
}
const results = [];
const json = {
  info: {
    date: new Date().toISOString().slice(0, 16) + "Z",
    load: readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" "),
    workers: 1,
    seconds: Number(secondsArg),
    client: `WebSocket e fetch do Node ${process.version}, sem taskset`,
  },
};

// 1. Conexões paradas.
const idle = Number(idleArg);
const baseRss = rssKiB();
let started = performance.now();
const sockets = [];
for (let i = 0; i < idle; i += 500) {
  const batch = await Promise.all(Array.from({ length: Math.min(500, idle - i) }, () => open("/api/eco")));
  sockets.push(...batch);
}
const openMs = performance.now() - started;
await sleep(500);
const idleRss = rssKiB();
results.push(
  `${idle} conexões paradas num isolate: abertas em ${(openMs / 1000).toFixed(2)} s (${Math.round(idle / (openMs / 1000))}/s, cada uma com o open no JS); ` +
    `RSS ${Math.round(baseRss / 1024)} → ${Math.round(idleRss / 1024)} MiB (${((idleRss - baseRss) / idle).toFixed(1)} KiB por conexão)`,
);
// Ainda respondem.
const sample = sockets.filter((_, i) => i % Math.max(1, Math.floor(idle / 20)) === 0);
const echoes = await Promise.all(
  sample.map(
    (ws) =>
      new Promise((r) => {
        ws.addEventListener("message", () => r(true), { once: true });
        ws.send("ping");
        setTimeout(() => r(false), 5000);
      }),
  ),
);
results.push(`amostra de ${sample.length} conexões paradas: ${echoes.filter(Boolean).length} responderam`);
json.idle = {
  connections: idle,
  openPerSec: Math.round(idle / (openMs / 1000)),
  rssMiB: [Math.round(baseRss / 1024), Math.round(idleRss / 1024)],
  kibPerConnection: Math.round(((idleRss - baseRss) / idle) * 10) / 10,
  sampled: sample.length,
  answered: echoes.filter(Boolean).length,
};
for (const ws of sockets) ws.close();
await sleep(1000);

console.error("   ok: conexões paradas");
// 2. Eco: 64 conexões, 16 mensagens em voo por conexão.
const seconds = Number(secondsArg);
const clients = await Promise.all(Array.from({ length: 64 }, () => open("/api/eco")));
let received = 0;
let running = true;
const payload = "x".repeat(64);
for (const ws of clients) {
  ws.addEventListener("message", () => {
    received++;
    if (running) ws.send(payload);
  });
  for (let k = 0; k < 16; k++) ws.send(payload);
}
await sleep(1000);
received = 0;
let ticks = cpuTicks();
started = performance.now();
await sleep(seconds * 1000);
let elapsed = (performance.now() - started) / 1000;
let cpu = (cpuTicks() - ticks) / 100 / elapsed;
results.push(`eco num isolate: ${Math.round(received / elapsed)} mensagens/s (64 conexões, 16 em voo; CPU do servidor ${(cpu * 100).toFixed(0)}%)`);
json.echo = { msgsPerSec: Math.round(received / elapsed), connections: 64, inFlight: 16, payloadBytes: 64, serverCpuPct: Math.round(cpu * 100) };
running = false;
for (const ws of clients) ws.close();
await sleep(500);

console.error("   ok: eco");
// 3. Fan-out: 1000 inscritos; 8 conexões publicam em sequência.
const subscribers = await Promise.all(Array.from({ length: 1000 }, () => open("/api/sala")));
let delivered = 0;
for (const ws of subscribers) ws.addEventListener("message", () => delivered++);
const publishers = subscribers.slice(0, 8);
running = true;
const pump = async (ws) => {
  while (running) {
    ws.send("p");
    await sleep(1);
  }
};
const pumps = publishers.map(pump);
ticks = cpuTicks();
started = performance.now();
await sleep(seconds * 1000);
running = false;
elapsed = (performance.now() - started) / 1000;
cpu = (cpuTicks() - ticks) / 100 / elapsed;
await Promise.all(pumps);
results.push(`fan-out: ${Math.round(delivered / elapsed)} entregas/s para 1000 inscritos (CPU do servidor ${(cpu * 100).toFixed(0)}%)`);
json.fanout = { deliveriesPerSec: Math.round(delivered / elapsed), subscribers: 1000, serverCpuPct: Math.round(cpu * 100) };
for (const ws of subscribers) ws.close();
await sleep(500);

console.error("   ok: fan-out");
// 4. SSE: 64 clientes lendo o stream de eventos de 64 bytes.
// 64: cada stream aberto ocupa uma das 64 renderizações simultâneas do isolate
// (Limits::max_inflight_per_isolate); o 65º stream fica esperando sem resposta.
const SSE_CLIENTS = 64;
const controllers = [];
let sseBytes = 0;
let counting = false;
await Promise.all(
  Array.from({ length: SSE_CLIENTS }, async () => {
    const controller = new AbortController();
    controllers.push(controller);
    const res = await fetch(`http://127.0.0.1:${port}/api/sse`, { signal: controller.signal });
    (async () => {
      try {
        for await (const chunk of res.body) if (counting) sseBytes += chunk.length;
      } catch {}
    })();
  }),
);
await sleep(1000);
counting = true;
ticks = cpuTicks();
started = performance.now();
await sleep(seconds * 1000);
counting = false;
elapsed = (performance.now() - started) / 1000;
cpu = (cpuTicks() - ticks) / 100 / elapsed;
for (const c of controllers) c.abort();
const events = Math.round(sseBytes / 64 / elapsed);
results.push(`SSE: ${events} eventos/s para ${SSE_CLIENTS} clientes (64 bytes cada; CPU do servidor ${(cpu * 100).toFixed(0)}%)`);
json.sse = { clients: SSE_CLIENTS, eventBytes: 64, eventsPerSec: events, serverCpuPct: Math.round(cpu * 100) };

kill();
rmSync(app, { recursive: true, force: true });
for (const line of results) console.log(line);
json.info.load_end = readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ");
writeFileSync(join(repo, "benchmarks/results/ws.json"), `${JSON.stringify(json, null, 2)}\n`);
process.exit(0);
