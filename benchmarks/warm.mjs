// Aquecimento pelo tráfego (Fase 15): a taxa de HIT nos primeiros segundos
// depois de um restart, com e sem o warm.json.
//
// 1. Grava: o servidor recebe tráfego Zipf (s = 1) sobre 1000 URLs de ISR
//    (/produto/[id], a página pesada) e, no SIGTERM, grava as mais acessadas.
// 2. Restart com aquecimento: o boot renderiza as top N antes de ouvir.
// 3. Restart frio: o mesmo binário com um warm.json vazio.
// Nos dois, o mesmo tráfego por alguns segundos, com a taxa de HIT por
// janela de 1 s.
//
// Uso: node benchmarks/warm.mjs [rodadas=3] [segundos=5] [conexões=16]
//   OXACT_BIN, SERVER_CPUS, WORKERS, SKIP_BUILD: como em benchmarks/ppr.mjs
//   TOPS           tamanhos do warm.json a medir (padrão "100,1000")
// Saída: benchmarks/results/warm-raw.tsv e um resumo em Markdown.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [rounds = 3, seconds = 5, connections = 16] = process.argv.slice(2).map(Number);
const root = resolve(import.meta.dirname, "..");
const app = join(root, "benchmarks/oxact-app");
const bin = process.env.OXACT_BIN ?? join(root, "target/release/oxact");
const cpus = process.env.SERVER_CPUS ?? "0-3";
const workers = process.env.WORKERS ?? "4";
let port = Number(process.env.PORT_BASE ?? 3680);
const URLS = 1000;

for (const file of readdirSync(join(root, "benchmarks/shared"))) {
  copyFileSync(join(root, "benchmarks/shared", file), join(app, "app", file));
}
// O warm liga pela config; aqui, pelo diretório (OXACT_WARM_DIR).
if (process.env.SKIP_BUILD !== "1") execFileSync(bin, ["build", "--app", app], { stdio: "ignore" });

// Zipf com s = 1: a URL k sai com probabilidade proporcional a 1/k.
const weights = Array.from({ length: URLS }, (_, i) => 1 / (i + 1));
const cumulative = [];
weights.reduce((sum, w, i) => (cumulative[i] = sum + w), 0);
const totalWeight = cumulative[URLS - 1];
// mulberry32: determinístico e sem perder precisão (inteiros de 32 bits).
let seed = 42;
function random() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function pick() {
  const target = random() * totalWeight;
  let lo = 0;
  let hi = URLS - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cumulative[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return `/produto/${lo + 1}`;
}

const TOPS = (process.env.TOPS ?? "100,1000").split(",").map(Number);

function start(dir, top = Math.max(...TOPS)) {
  port++;
  const child = spawn("taskset", ["-c", cpus, bin, "start", "--dist", "dist", "--port", String(port), "--workers", workers], {
    cwd: app,
    stdio: "ignore",
    env: { ...process.env, OXACT_WARM_DIR: dir, OXACT_WARM_TOP: String(top) },
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: connections });
  const request = (path) =>
    new Promise((resolvePromise, reject) => {
      const started = performance.now();
      const req = http.get({ host: "127.0.0.1", port, path, agent }, (res) => {
        res.resume();
        res.on("end", () => resolvePromise({ cache: res.headers["x-oxact-cache"], ms: performance.now() - started }));
      });
      req.on("error", reject);
    });
  const stopped = new Promise((r) => child.on("exit", r));
  return {
    request,
    async ready() {
      const started = performance.now();
      for (let i = 0; i < 2000; i++) {
        try {
          await request("/leve");
          return performance.now() - started;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      throw new Error("o servidor não subiu");
    },
    async stop() {
      child.kill("SIGTERM");
      await stopped;
      agent.destroy();
    },
  };
}

/** Tráfego Zipf por `seconds`: HIT por janela de 1 s e p50 do tempo total. */
async function traffic(server) {
  const windows = Array.from({ length: seconds }, () => ({ hit: 0, all: 0 }));
  const times = [];
  // As primeiras requisições depois do boot, em ordem de envio.
  const early = [];
  const started = performance.now();
  const deadline = started + seconds * 1000;
  const loop = async () => {
    while (performance.now() < deadline) {
      const sent = performance.now();
      const order = early.length;
      if (order < 500) early.push(false);
      const { cache, ms } = await server.request(pick());
      if (order < 500) early[order] = cache === "HIT" || cache === "STALE";
      const w = windows[Math.min(seconds - 1, Math.floor((sent - started) / 1000))];
      w.all++;
      if (cache === "HIT" || cache === "STALE") w.hit++;
      times.push(ms);
    }
  };
  await Promise.all(Array.from({ length: connections }, loop));
  times.sort((a, b) => a - b);
  const hits = windows.reduce((s, w) => s + w.hit, 0);
  const all = windows.reduce((s, w) => s + w.all, 0);
  return {
    windows,
    rate: hits / all,
    requests: all,
    first: early.filter(Boolean).length / Math.max(1, early.length),
    p50: times[Math.floor(times.length / 2)],
    p99: times[Math.floor(times.length * 0.99)],
  };
}

const rows = [["round", "mode", "boot_ms", "requests", "hit_first_500", "hit_rate", ...Array.from({ length: seconds }, (_, i) => `hit_${i + 1}s`), "p50_ms", "p99_ms"]];
const MODES = ["cold", ...TOPS.map((t) => `warm-${t}`)];
const results = Object.fromEntries(MODES.map((m) => [m, []]));
for (let round = 1; round <= rounds; round++) {
  const dir = mkdtempSync(join(tmpdir(), "rr-warm-bench-"));
  const empty = mkdtempSync(join(tmpdir(), "rr-warm-vazio-"));
  writeFileSync(join(empty, "warm.json"), JSON.stringify({ version: 1, updated: 0, urls: [] }));
  writeFileSync(join(dir, "warm.json"), JSON.stringify({ version: 1, updated: 0, urls: [] }));
  // 1. Grava o tráfego (o SIGTERM grava o warm.json).
  const recorder = start(dir);
  await recorder.ready();
  seed = 7 + round;
  await traffic(recorder);
  await recorder.stop();
  const saved = JSON.parse(readFileSync(join(dir, "warm.json"), "utf8")).urls.length;
  console.error(`rodada ${round}: warm.json com ${saved} URLs`);

  // 2 e 3, na mesma rodada, com a ordem girando entre as rodadas.
  const modes = MODES.map((_, i) => MODES[(i + round) % MODES.length]);
  for (const mode of modes) {
    const top = mode === "cold" ? undefined : Number(mode.split("-")[1]);
    // Cada modo com a sua cópia: o servidor também grava no SIGTERM.
    const own = mkdtempSync(join(tmpdir(), `rr-warm-${mode}-`));
    copyFileSync(join(mode === "cold" ? empty : dir, "warm.json"), join(own, "warm.json"));
    const server = start(own, top);
    const boot = await server.ready();
    seed = 1000 + round; // o mesmo tráfego nos dois
    const result = await traffic(server);
    await server.stop();
    rmSync(own, { recursive: true, force: true });
    results[mode].push({ boot, ...result });
    rows.push([round, mode, boot.toFixed(0), result.requests, result.first.toFixed(3), result.rate.toFixed(3), ...result.windows.map((w) => (w.hit / Math.max(1, w.all)).toFixed(3)), result.p50.toFixed(2), result.p99.toFixed(2)]);
    console.error(`rodada ${round} ${mode}: boot ${boot.toFixed(0)} ms, HIT 500 ${(result.first * 100).toFixed(1)}%, HIT ${(result.rate * 100).toFixed(1)}%, p99 ${result.p99.toFixed(2)} ms`);
  }
  rmSync(dir, { recursive: true, force: true });
  rmSync(empty, { recursive: true, force: true });
}
mkdirSync(join(root, "benchmarks/results"), { recursive: true });
writeFileSync(join(root, "benchmarks/results/warm-raw.tsv"), `${rows.map((r) => r.join("\t")).join("\n")}\n`);

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const range = (values, fmt) => (values.length > 1 ? ` (${fmt(Math.min(...values))}–${fmt(Math.max(...values))})` : "");
const pct = (v) => `${(v * 100).toFixed(0)}%`;
console.log(`| Restart | Boot até responder (ms) | HIT nas 500 primeiras | HIT 1º s | HIT em ${seconds} s | p50 (ms) | p99 (ms) |`);
console.log(`|---|---:|---:|---:|---:|---:|---:|`);
for (const mode of MODES) {
  const list = results[mode];
  const col = (fn, fmt) => {
    const values = list.map(fn);
    return `${fmt(median(values))}${range(values, fmt)}`;
  };
  const ms0 = (v) => v.toFixed(0);
  const ms2 = (v) => v.toFixed(2);
  const label = mode === "cold" ? "frio (warm.json vazio)" : `com warm.json, top ${mode.split("-")[1]}`;
  console.log(
    `| ${label} | ${col((r) => r.boot, ms0)} | ${col((r) => r.first, pct)} | ${col((r) => r.windows[0].hit / Math.max(1, r.windows[0].all), pct)} | ${col((r) => r.rate, pct)} | ${col((r) => r.p50, ms2)} | ${col((r) => r.p99, ms2)} |`,
  );
}
