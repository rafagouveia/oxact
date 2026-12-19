// PPR (ADR-0017) contra SSR com streaming e contra ISR, na mesma página:
// a tabela pesada do benchmark como shell e um buraco de 50 ms. No oxact,
// no Next.js (PPR com `cacheComponents`, app benchmarks/next-ppr-app, e SSR
// com streaming no benchmarks/next-app) e no Vinext (só SSR com streaming:
// PPR é uma lacuna conhecida dele, veja o README do vinext).
//
// Mede, por cenário, o tempo até o primeiro byte (TTFB) e até o fim da
// resposta: em série (uma requisição por vez, a latência de quem chega) e com
// conexões simultâneas (onde o custo de CPU do shell aparece). As rodadas são
// intercaladas (a ordem dos cenários gira), para a carga da máquina pesar
// igual em todos. "Série" manda o Accept-Encoding de um navegador (cada
// servidor escolhe a compressão) e, à parte, sem compressão.
//
// Uso: node benchmarks/ppr.mjs [rodadas=3] [segundos=5] [conexões=16]
//   OXACT_BIN  binário (padrão: target/release/oxact; copie-o para
//                  fora do target/ antes de medir)
//   SERVER_CPUS    núcleos dos servidores (taskset), padrão 0 (1 núcleo)
//   LOAD_CPUS      núcleos deste cliente, padrão: os que não são do núcleo
//                  físico de SERVER_CPUS
//   WORKERS        isolates do oxact (padrão: 1); Node: 1 processo
//   ONLY           alvos (padrão "oxact next vinext")
//   SKIP_BUILD=1   não refaz os builds
//   PORT_BASE      porta inicial (padrão 3660)
// Saída: benchmarks/results/ppr-raw.tsv, ppr.json (lido por report.mjs) e um
// resumo em Markdown.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const [rounds = 3, seconds = 5, connections = 16] = process.argv.slice(2).map(Number);
const root = resolve(import.meta.dirname, "..");
const B = join(root, "benchmarks");
const bin = process.env.OXACT_BIN ?? join(root, "target/release/oxact");
const cpus = process.env.SERVER_CPUS ?? "0";
const workers = process.env.WORKERS ?? "1";
const only = (process.env.ONLY ?? "oxact next vinext").split(/\s+/).filter(Boolean);
let port = Number(process.env.PORT_BASE ?? 3660);
const env = { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" };

// O cliente fora do núcleo físico dos servidores.
const loadCpus =
  process.env.LOAD_CPUS ??
  (() => {
    const all = Number(execFileSync("nproc", ["--all"], { encoding: "utf8" }));
    const first = Number(cpus.split(/[,-]/)[0]);
    let siblings = String(first);
    try {
      siblings = readFileSync(`/sys/devices/system/cpu/cpu${first}/topology/thread_siblings_list`, "utf8").trim();
    } catch {}
    const taken = new Set(siblings.split(",").flatMap((p) => {
      const [a, b = a] = p.split("-").map(Number);
      return Array.from({ length: b - a + 1 }, (_, i) => a + i);
    }));
    return Array.from({ length: all }, (_, i) => i).filter((i) => !taken.has(i)).join(",");
  })();
try {
  execFileSync("taskset", ["-pc", loadCpus, String(process.pid)], { stdio: "ignore" });
} catch {}

execFileSync("node", [join(B, "shared/preparar.mjs")]);
const APPS = {
  oxact: {
    dir: join(B, "oxact-app"),
    build: () => execFileSync(bin, ["build", "--app", join(B, "oxact-app")], { stdio: "ignore" }),
    cmd: (p) => [bin, "start", "--dist", "dist", "--port", String(p), "--workers", workers],
  },
  next: {
    dir: join(B, "next-app"),
    build: () => execFileSync("node", ["node_modules/next/dist/bin/next", "build"], { cwd: join(B, "next-app"), env, stdio: "ignore" }),
    cmd: (p) => ["node", "node_modules/next/dist/bin/next", "start", "-p", String(p)],
  },
  "next-ppr": {
    dir: join(B, "next-ppr-app"),
    build: () => execFileSync("node", ["node_modules/next/dist/bin/next", "build"], { cwd: join(B, "next-ppr-app"), env, stdio: "ignore" }),
    cmd: (p) => ["node", "node_modules/next/dist/bin/next", "start", "-p", String(p)],
  },
  vinext: {
    dir: join(B, "vinext-app"),
    build: () => execFileSync("node", ["node_modules/vite/bin/vite.js", "build"], { cwd: join(B, "vinext-app"), env, stdio: "ignore" }),
    cmd: (p) => ["node", "node_modules/vinext/dist/cli.js", "start", "-p", String(p)],
  },
};
// alvo, framework, cenário, app, caminho e quando o aquecimento terminou.
const SCENARIOS = [
  { target: "oxact", framework: "oxact", name: "ssr", app: "oxact", path: "/ppr-ssr" },
  { target: "oxact", framework: "oxact", name: "isr", app: "oxact", path: "/ppr-isr", ready: (h) => h["x-oxact-cache"] === "HIT" },
  { target: "oxact", framework: "oxact", name: "ppr", app: "oxact", path: "/ppr", ready: (h) => h["x-oxact-ppr"] === "resume" },
  { target: "next", framework: "next", name: "ssr", app: "next", path: "/ppr-ssr" },
  { target: "next", framework: "next", name: "ppr", app: "next-ppr", path: "/ppr" },
  { target: "vinext", framework: "vinext", name: "ssr", app: "vinext", path: "/ppr-ssr" },
].filter((s) => only.includes(s.framework));

const servers = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const agents = {};
for (const key of new Set(SCENARIOS.map((s) => s.app))) {
  const app = APPS[key];
  if (process.env.SKIP_BUILD !== "1") app.build();
  const p = ++port;
  const [cmd, ...args] = app.cmd(p);
  const child = spawn("taskset", ["-c", cpus, cmd, ...args], { cwd: app.dir, env, stdio: "ignore", detached: true });
  servers[key] = { port: p, child };
  agents[key] = new http.Agent({ keepAlive: true, maxSockets: connections });
}
const stopAll = () => {
  for (const { child } of Object.values(servers)) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
  }
};
process.on("exit", stopAll);

/** CPU (utime + stime) da árvore de processos do servidor, em ms. */
const tick = 100;
function treeCpu(rootPid) {
  const parent = new Map();
  const ticks = new Map();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const fields = readFileSync(`/proc/${entry}/stat`, "utf8").split(") ")[1].split(" ");
      parent.set(Number(entry), Number(fields[1]));
      ticks.set(Number(entry), Number(fields[11]) + Number(fields[12]));
    } catch {}
  }
  let total = 0;
  for (const [pid, t] of ticks) {
    let q = pid;
    while (q && q !== rootPid && parent.has(q)) q = parent.get(q);
    if (q === rootPid) total += t;
  }
  return (total * 1000) / tick;
}

const BROWSER = "gzip, deflate, br, zstd";
/** Uma requisição: TTFB e total em ms, e os headers. */
function request(app, path, encoding = BROWSER) {
  return new Promise((resolvePromise, reject) => {
    const started = performance.now();
    let first = 0;
    const req = http.get({ host: "127.0.0.1", port: servers[app].port, path, agent: agents[app], headers: { "accept-encoding": encoding } }, (res) => {
      res.on("data", () => {
        if (!first) first = performance.now();
      });
      res.on("end", () => {
        const end = performance.now();
        resolvePromise({ ttfb: (first || end) - started, total: end - started, headers: res.headers, status: res.statusCode });
      });
    });
    req.on("error", reject);
  });
}

for (const key of Object.keys(servers)) {
  for (let i = 0; ; i++) {
    try {
      if ((await request(key, "/leve")).status === 200) break;
    } catch {}
    if (i > 600) throw new Error(`o servidor não subiu: ${key}`);
    await sleep(50);
  }
}

// Aquecimento: o shell do PPR e a página do ISR entram no cache; o JIT esquenta.
for (const { app, path, ready } of SCENARIOS) {
  for (let i = 0; i < 400; i++) {
    const { headers, status } = await request(app, path);
    if (status !== 200) throw new Error(`${app} ${path}: ${status}`);
    if ((!ready || ready(headers)) && i > 50) break;
  }
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
};

async function serial(app, path, count, encoding) {
  const ttfb = [];
  const total = [];
  for (let i = 0; i < count; i++) {
    const r = await request(app, path, encoding);
    ttfb.push(r.ttfb);
    total.push(r.total);
  }
  return { ttfb, total, count };
}

async function concurrent(app, path) {
  const ttfb = [];
  const total = [];
  const deadline = performance.now() + seconds * 1000;
  const loop = async () => {
    while (performance.now() < deadline) {
      const r = await request(app, path);
      ttfb.push(r.ttfb);
      total.push(r.total);
    }
  };
  const started = performance.now();
  const before = treeCpu(servers[app].child.pid);
  await Promise.all(Array.from({ length: connections }, loop));
  const used = treeCpu(servers[app].child.pid) - before;
  return { ttfb, total, rps: ttfb.length / ((performance.now() - started) / 1000), cpu: used / ttfb.length };
}

const info = {
  date: new Date().toISOString().slice(0, 16) + "Z",
  load: readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" "),
  server_cpus: cpus,
  load_cpus: loadCpus,
  workers: Number(workers),
  rounds,
  seconds,
  connections,
  accept_encoding: BROWSER,
};
const rows = [["round", "target", "scenario", "mode", "ttfb_p50", "ttfb_p99", "total_p50", "total_p99", "rps", "cpu_ms_per_req"]];
const summary = new Map();
for (let round = 1; round <= rounds; round++) {
  const order = SCENARIOS.map((_, i) => SCENARIOS[(i + round) % SCENARIOS.length]);
  for (const { target, name, app, path } of order) {
    const s = await serial(app, path, 200);
    const plain = await serial(app, path, 200, "identity");
    const c = await concurrent(app, path);
    for (const [mode, data, rps, perRequest] of [
      ["serie", s, "", ""],
      ["serie-sem-compressao", plain, "", ""],
      [`${connections}conn`, c, c.rps.toFixed(0), c.cpu.toFixed(3)],
    ]) {
      const row = [
        round,
        target,
        name,
        mode,
        percentile(data.ttfb, 50).toFixed(2),
        percentile(data.ttfb, 99).toFixed(2),
        percentile(data.total, 50).toFixed(2),
        percentile(data.total, 99).toFixed(2),
        rps,
        perRequest,
      ];
      rows.push(row);
      const key = `${target}|${name}|${mode}`;
      if (!summary.has(key)) summary.set(key, []);
      summary.get(key).push(row);
    }
    console.error(`rodada ${round} ${target} ${name}: série TTFB p50 ${percentile(s.ttfb, 50).toFixed(2)} ms, ${connections} conexões ${c.rps.toFixed(0)} req/s`);
  }
}
info.load_end = readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ");
writeFileSync(join(B, "results/ppr-raw.tsv"), `${rows.map((r) => r.join("\t")).join("\n")}\n`);
stopAll();

// Mediana das rodadas, com o intervalo (mínimo–máximo) entre parênteses.
const values = (list, index) => list.filter((row) => row[index] !== "").map((row) => Number(row[index]));
const cell = (list, index) => {
  const v = values(list, index);
  if (v.length === 0) return "—";
  const fmt = (x) => (x >= 100 ? x.toFixed(0) : x.toFixed(2));
  return v.length > 1 ? `${fmt(percentile(v, 50))} (${fmt(Math.min(...v))}–${fmt(Math.max(...v))})` : fmt(v[0]);
};
const json = { info, rows: [] };
console.log(`| Alvo | Cenário | Modo | TTFB p50 (ms) | TTFB p99 | Completo p50 (ms) | Completo p99 | req/s | CPU/req (ms) |`);
console.log(`|---|---|---|---:|---:|---:|---:|---:|---:|`);
for (const [key, list] of summary) {
  const [target, name, mode] = key.split("|");
  console.log(`| ${target} | ${name} | ${mode} | ${cell(list, 4)} | ${cell(list, 5)} | ${cell(list, 6)} | ${cell(list, 7)} | ${cell(list, 8)} | ${cell(list, 9)} |`);
  const med = (i) => (values(list, i).length ? Math.round(percentile(values(list, i), 50) * 1000) / 1000 : null);
  json.rows.push({
    target,
    framework: target,
    scenario: name,
    mode,
    ttfb_p50: med(4),
    ttfb_p99: med(5),
    total_p50: med(6),
    total_p99: med(7),
    rps: med(8),
    cpu_ms_per_req: med(9),
    rounds: list.length,
  });
}
writeFileSync(join(B, "results/ppr.json"), `${JSON.stringify(json, null, 2)}\n`);
process.exit(0);
