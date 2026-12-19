#!/usr/bin/env node
// Benchmark do ciclo de desenvolvimento e deploy: oxact x Next.js x Vinext x
// React Router, com as mesmas páginas do benchmark de SSR (benchmarks/shared/).
//
// Uso: node benchmarks/dev.mjs [opções]
//   --rounds N        rodadas de cada medição (padrão 5); o relatório usa a mediana
//   --edits N         edições medidas no HMR, depois de 1 de aquecimento (padrão 10)
//   --only a,b        só esses frameworks: oxact, next, vinext, react-router
//   --skip a,b        pula fases: build, dev, hmr, deploy
//   --chrome CAMINHO  Chromium para o dev e o HMR (padrão: chrome-headless-shell do
//                     Playwright em ~/.cache/ms-playwright, senão brave-browser)
//   --compress X      compressão do pacote de deploy: zstd (padrão), gzip, none
//   --out DIR         onde gravar dev-latest.json e dev-latest.md (padrão benchmarks/results)
//   --no-setup        não roda cargo build nem pnpm install antes
//   BENCH_OXACT   binário do oxact (padrão target/release/oxact)
//
// Mede, para cada framework:
//   1. build de produção limpo (apaga dist/.next/build e os caches do framework);
//   2. rebuild depois de mudar uma linha da página, sem limpar nada;
//   3. subida do servidor de dev até o 1º 200 em "/" com a página compilada,
//      com os caches de dev apagados (frio) e mantidos da subida anterior (morno),
//      e até a página hidratada no navegador (o cliente também compilado);
//   4. HMR: da gravação do arquivo até o <h1> atualizado num Chromium headless (CDP);
//   5. artefato de deploy: tamanho e número de arquivos;
//   6. deploy local de ponta a ponta: build, montar o artefato, empacotar (tar),
//      extrair numa pasta limpa, iniciar e esperar o 1º 200.
// As rodadas são intercaladas (cada rodada passa por todos os frameworks, em
// ordem rotativa) para que ruído da máquina não caia todo num framework só.
//
// Resultado: <out>/dev-latest.json (amostras cruas e medianas, por métrica e por
// framework, mais uma lista plana em "rows") e <out>/dev-latest.md (tabelas).
// Não altera o framework: só os apps de benchmarks/ (as páginas são copiadas de
// benchmarks/shared/ e restauradas no fim).

import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, mkdtempSync, cpSync, lstatSync, readdirSync, statSync, renameSync } from "node:fs";
import { tmpdir, cpus, totalmem, homedir, release } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { launch, sleep, waitFor } from "../tests/smoke/cdp.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const B = join(ROOT, "benchmarks");
const OXACT = process.env.BENCH_OXACT ?? join(ROOT, "target/release/oxact");

const { values: opts } = parseArgs({
  options: {
    rounds: { type: "string", default: "5" },
    edits: { type: "string", default: "10" },
    only: { type: "string", default: "oxact,next,vinext,react-router" },
    skip: { type: "string", default: "" },
    chrome: { type: "string" },
    compress: { type: "string", default: "zstd" },
    out: { type: "string", default: join(B, "results") },
    "no-setup": { type: "boolean", default: false },
  },
});
const ROUNDS = Number(opts.rounds);
const EDITS = Number(opts.edits);
const ONLY = opts.only.split(",").filter(Boolean);
const SKIP = new Set(opts.skip.split(",").filter(Boolean));
const OUT = resolve(opts.out);
const TAR_FLAG = { zstd: ["--zstd"], gzip: ["-z"], none: [] }[opts.compress];
if (!TAR_FLAG) throw new Error(`--compress: ${opts.compress}`);
const TAR_EXT = { zstd: ".tar.zst", gzip: ".tar.gz", none: ".tar" }[opts.compress];

const TITLE = "Benchmark de SSR";
const PAGE = (dir) => join(dir, "app/bench-page.tsx");
const SHARED_PAGE = join(B, "shared/bench-page.tsx");
const WORK = mkdtempSync(join(tmpdir(), "oxact-dev-bench-"));

const env = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: "1",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  // A saída standalone é a forma que o Next recomenda para servidor próprio
  // (lida em benchmarks/next-app/next.config.ts).
  BENCH_NEXT_STANDALONE: "1",
};
delete env.NODE_ENV;
const prodEnv = { ...env, NODE_ENV: "production" };

// ---------------------------------------------------------------- utilidades

const now = () => performance.now();
const rm = (...paths) => paths.forEach((p) => rmSync(p, { recursive: true, force: true }));
const log = (...a) => console.log(...a);

/** Roda um comando até o fim, sem poluir a saída; mostra tudo se falhar. Devolve ms. */
function run(cmd, args, { cwd = ROOT, env: e = env } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = now();
    const child = spawn(cmd, args, { cwd, env: e, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", reject);
    child.on("close", (code) => {
      const ms = now() - t0;
      if (code === 0) resolve(ms);
      else reject(new Error(`falhou (${code}): ${cmd} ${args.join(" ")}\n${output}`));
    });
  });
}

let nextPort = 4600;
const port = () => ++nextPort;

/** Sobe um servidor no próprio grupo de processos e espera o 1º 200 em "/". */
async function serve(cmd, args, { cwd, env: e, port: p, expect = TITLE, timeout = 120000 }) {
  const t0 = now();
  const child = spawn(cmd, args, { cwd, env: e, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  let exited = false;
  child.on("exit", () => (exited = true));
  const server = {
    child,
    get output() {
      return output;
    },
    async stop() {
      if (exited) return;
      const done = new Promise((r) => child.on("exit", r));
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      const t = setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }, 5000);
      await done;
      clearTimeout(t);
      // Filhos que sobrarem no grupo (workers do Next, esbuild do Vite).
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    },
  };
  live.add(server);
  for (;;) {
    if (exited) throw new Error(`o servidor saiu antes de responder: ${cmd} ${args.join(" ")}\n${output}`);
    try {
      const res = await fetch(`http://127.0.0.1:${p}/`);
      const body = await res.text();
      if (res.status === 200 && body.includes(expect)) {
        server.t0 = t0;
        server.ms = now() - t0;
        return server;
      }
    } catch {}
    if (now() - t0 > timeout) {
      await server.stop();
      throw new Error(`não respondeu em ${timeout} ms: ${cmd} ${args.join(" ")}\n${output}`);
    }
    await sleep(10);
  }
}
const live = new Set();
async function stopAll() {
  for (const s of live) await s.stop();
  live.clear();
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await stopAll();
    restorePages();
    rm(WORK);
    process.exit(130);
  });
}

/** Tamanho (bytes dos arquivos regulares, sem seguir links) e contagem de um diretório. */
function dirStats(path) {
  let bytes = 0;
  let files = 0;
  let symlinks = 0;
  const walk = (p) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) symlinks++;
    else if (st.isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
    else if (st.isFile()) {
      bytes += st.size;
      files++;
    }
  };
  walk(path);
  return { bytes, files, symlinks };
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const median = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const p95 = s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
  const r = (x) => Math.round(x * 10) / 10;
  return { samples: samples.map(r), median: r(median), min: r(s[0]), max: r(s.at(-1)), p95: r(p95), n: s.length };
}

const editPage = (dir, suffix) =>
  writeFileSync(PAGE(dir), readFileSync(SHARED_PAGE, "utf8").replace(`<h1>${TITLE}</h1>`, `<h1>${TITLE}${suffix}</h1>`));
function restorePages() {
  for (const fw of Object.values(FRAMEWORKS)) cpSync(SHARED_PAGE, PAGE(fw.dir));
}

const version = (pkgDir) => {
  try {
    return JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------- frameworks

const NEXT_DIR = join(B, "next-app");
const RR_DIR = join(B, "react-router-app");
const VX_DIR = join(B, "vinext-app");
const VX_VITE = join(VX_DIR, "node_modules/vite/bin/vite.js");
const RS_DIR = join(B, "oxact-app");
const NEXT_BIN = join(NEXT_DIR, "node_modules/next/dist/bin/next");
const RR_BIN = join(RR_DIR, "node_modules/@react-router/dev/bin.cjs");

const FRAMEWORKS = {
  oxact: {
    label: "oxact",
    dir: RS_DIR,
    // Vite sem cache persistente de build; o oxact grava tudo em dist/.
    clean: () => rm(join(RS_DIR, "dist"), join(RS_DIR, "node_modules/.vite"), join(RS_DIR, "node_modules/.vite-temp")),
    builds: {
      oxact: () => run(OXACT, ["build", "--app", RS_DIR]),
      "oxact-binary": () => run(OXACT, ["build", "--app", RS_DIR, "--binary", join(WORK, "oxact-app-bin")]),
    },
    devClean: () => rm(join(RS_DIR, "node_modules/.vite"), join(RS_DIR, "node_modules/.vite-temp")),
    dev: (p) => serve(OXACT, ["dev", "--app", RS_DIR, "--port", String(p)], { cwd: RS_DIR, env, port: p }),
    deploy: {
      description: "executável único gerado por `oxact build --binary` (sem Node no servidor)",
      build: () => run(OXACT, ["build", "--app", RS_DIR, "--binary", join(WORK, "oxact-app-bin")]),
      assemble: async (art) => {
        mkdirSync(art);
        renameSync(join(WORK, "oxact-app-bin"), join(art, "app"));
      },
      start: (dir, p) => serve("./app", ["--port", String(p)], { cwd: dir, env: prodEnv, port: p }),
    },
  },
  next: {
    label: "Next.js",
    dir: NEXT_DIR,
    // .next inteiro: saída, .next/cache (cache de build) e .next/dev (cache do dev).
    clean: () => rm(join(NEXT_DIR, ".next")),
    builds: { next: () => run("node", [NEXT_BIN, "build"], { cwd: NEXT_DIR }) },
    devClean: () => rm(join(NEXT_DIR, ".next")),
    dev: (p) => serve("node", [NEXT_BIN, "dev", "-p", String(p), "-H", "127.0.0.1"], { cwd: NEXT_DIR, env, port: p }),
    deploy: {
      description:
        "`output: \"standalone\"` (.next/standalone com o node_modules mínimo rastreado) + .next/static copiado para dentro, como na documentação do Next; precisa de Node no servidor",
      build: () => run("node", [NEXT_BIN, "build"], { cwd: NEXT_DIR }),
      assemble: async (art) => {
        // O standalone fica aninhado no caminho do app dentro do monorepo.
        const sa = join(NEXT_DIR, ".next/standalone");
        cpSync(sa, art, { recursive: true, verbatimSymlinks: true });
        cpSync(join(NEXT_DIR, ".next/static"), join(art, "benchmarks/next-app/.next/static"), { recursive: true });
      },
      start: (dir, p) =>
        serve("node", ["benchmarks/next-app/server.js"], {
          cwd: dir,
          env: { ...prodEnv, PORT: String(p), HOSTNAME: "127.0.0.1" },
          port: p,
        }),
    },
  },
  vinext: {
    label: "Vinext",
    dir: VX_DIR,
    // Vite sem cache persistente de build; tudo em dist/.
    clean: () => rm(join(VX_DIR, "dist"), join(VX_DIR, "node_modules/.vite"), join(VX_DIR, "node_modules/.vite-temp")),
    builds: { vinext: () => run("node", [VX_VITE, "build"], { cwd: VX_DIR }) },
    devClean: () => rm(join(VX_DIR, "node_modules/.vite"), join(VX_DIR, "node_modules/.vite-temp")),
    dev: (p) => serve("node", [VX_VITE, "dev", "--port", String(p), "--strictPort", "--host", "127.0.0.1"], { cwd: VX_DIR, env, port: p }),
    deploy: {
      description:
        "`output: \"standalone\"` do vinext (dist/standalone com server.js, o build e o node_modules de produção), servido com `node server.js`; precisa de Node no servidor",
      build: () => run("node", [VX_VITE, "build"], { cwd: VX_DIR }),
      assemble: async (art) => {
        cpSync(join(VX_DIR, "dist/standalone"), art, { recursive: true, verbatimSymlinks: true });
      },
      start: (dir, p) =>
        serve("node", ["server.js"], {
          cwd: dir,
          env: { ...prodEnv, PORT: String(p), HOST: "127.0.0.1" },
          port: p,
        }),
    },
  },
  "react-router": {
    label: "React Router",
    dir: RR_DIR,
    clean: () => rm(join(RR_DIR, "build"), join(RR_DIR, ".react-router"), join(RR_DIR, "node_modules/.vite"), join(RR_DIR, "node_modules/.vite-temp")),
    builds: { "react-router": () => run("node", [RR_BIN, "build"], { cwd: RR_DIR }) },
    devClean: () => rm(join(RR_DIR, ".react-router"), join(RR_DIR, "node_modules/.vite"), join(RR_DIR, "node_modules/.vite-temp")),
    dev: (p) => serve("node", [RR_BIN, "dev", "--port", String(p), "--strictPort", "--host", "127.0.0.1"], { cwd: RR_DIR, env, port: p }),
    deploy: {
      description:
        "build/ + package.json + node_modules só de produção (`pnpm deploy --prod`, do store local, sem rede); servido com `react-router-serve`; precisa de Node no servidor",
      build: () => run("node", [RR_BIN, "build"], { cwd: RR_DIR }),
      assemble: async (art) => {
        const tmp = join(WORK, "rr-deploy");
        rm(tmp);
        await run("corepack", ["pnpm", "--filter", "bench-react-router", "deploy", "--prod", "--prefer-offline", tmp]);
        mkdirSync(art);
        renameSync(join(tmp, "node_modules"), join(art, "node_modules"));
        cpSync(join(RR_DIR, "build"), join(art, "build"), { recursive: true });
        cpSync(join(RR_DIR, "package.json"), join(art, "package.json"));
        rm(tmp);
      },
      start: (dir, p) =>
        serve("node", ["node_modules/@react-router/serve/bin.cjs", "./build/server/index.js"], {
          cwd: dir,
          env: { ...prodEnv, PORT: String(p), HOST: "127.0.0.1" },
          port: p,
        }),
    },
  },
};
const fws = ONLY.map((k) => {
  if (!FRAMEWORKS[k]) throw new Error(`framework desconhecido: ${k}`);
  return [k, FRAMEWORKS[k]];
});
/** Ordem rotativa por rodada. */
const order = (round) => fws.map((_, i) => fws[(i + round) % fws.length]);

// ---------------------------------------------------------------- medições

const samples = {}; // métrica -> framework -> [valores]
const push = (metric, fw, value) => (((samples[metric] ??= {})[fw] ??= []).push(value));
const extra = { hmr: {}, artifacts: {} };

async function phaseBuild() {
  for (let r = 0; r < ROUNDS; r++) {
    log(`==> build · rodada ${r + 1} de ${ROUNDS}`);
    for (const [, fw] of order(r)) {
      restorePages();
      for (const [variant, build] of Object.entries(fw.builds)) {
        fw.clean();
        const ms = await build();
        push("build_clean", variant, ms);
        log(`   ${variant}: limpo ${(ms / 1000).toFixed(2)} s`);
      }
      // Rebuild: uma linha mudada, nada apagado (o build anterior e os caches ficam).
      for (const [variant, build] of Object.entries(fw.builds)) {
        editPage(fw.dir, ` (rebuild ${r}-${variant})`);
        const ms = await build();
        push("rebuild", variant, ms);
        log(`   ${variant}: rebuild ${(ms / 1000).toFixed(2)} s`);
      }
      restorePages();
    }
  }
}

const HYDRATED = `(() => { const h = document.querySelector('h1'); return !!h && Object.keys(h).some(k => k.startsWith('__reactFiber')); })()`;

async function phaseDev() {
  const page = await launch(findChrome(), 9343);
  try {
    for (let r = 0; r < ROUNDS; r++) {
      log(`==> dev · rodada ${r + 1} de ${ROUNDS}`);
      for (const [key, fw] of order(r)) {
        restorePages();
        fw.devClean();
        const line = [];
        for (const kind of ["cold", "warm"]) {
          const p = port();
          const s = await fw.dev(p);
          // Depois do 1º 200, abre a página e espera a hidratação (o cliente
          // também precisa ser compilado), contando desde o início do processo.
          await page.navigate(`http://127.0.0.1:${p}/`);
          const ok = await waitFor(() => page.evaluate(HYDRATED), { timeout: 60000, interval: 10 });
          const hydrated = now() - s.t0;
          await page.navigate("about:blank");
          await s.stop();
          if (!ok) throw new Error(`${key}: a página não hidratou no dev`);
          push(`dev_start_${kind}`, key, s.ms);
          push(`dev_hydrated_${kind}`, key, hydrated);
          line.push(`${kind === "cold" ? "frio" : "morno"} ${s.ms.toFixed(0)} ms (hidratada ${hydrated.toFixed(0)} ms)`);
        }
        log(`   ${key}: ${line.join(" · ")}`);
      }
    }
  } finally {
    page.close();
  }
}

function findChrome() {
  if (opts.chrome) return opts.chrome;
  const pw = join(homedir(), ".cache/ms-playwright");
  if (existsSync(pw)) {
    for (const d of readdirSync(pw).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse()) {
      const p = join(pw, d, "chrome-headless-shell-linux64/chrome-headless-shell");
      if (existsSync(p)) return p;
      const q = join(pw, d, "chrome-linux/headless_shell");
      if (existsSync(q)) return q;
    }
  }
  for (const p of ["/usr/bin/brave-browser", "/usr/bin/google-chrome", "/usr/bin/chromium"]) if (existsSync(p)) return p;
  throw new Error("nenhum Chromium encontrado; passe --chrome");
}

async function phaseHmr() {
  const chrome = findChrome();
  extra.chrome = chrome;
  try {
    extra.chromeVersion = execFileSync(chrome, ["--version"], { encoding: "utf8" }).trim();
  } catch {}
  for (const [key, fw] of fws) {
    log(`==> hmr · ${key}`);
    restorePages();
    const p = port();
    const server = await fw.dev(p);
    const page = await launch(chrome, 9343);
    let reloads = 0;
    try {
      await page.navigate(`http://127.0.0.1:${p}/`);
      // Hidratado: o React marca os nós do DOM com __reactFiber$… (vale nos três).
      const hydrated = await waitFor(() => page.evaluate(HYDRATED), { timeout: 60000, interval: 50 });
      if (!hydrated) throw new Error(`${key}: a página não hidratou`);
      // O cliente de HMR conecta logo depois da hidratação; uma folga evita medir a conexão.
      await sleep(1000);
      const times = [];
      // i = -1: aquecimento (a primeira edição inclui compilar o módulo de novo).
      for (let i = -1; i < EDITS; i++) {
        const marker = `HMR-${i + 1}-${Date.now()}`;
        await page.evaluate(`(() => {
          window.__hmrAt = null;
          window.__hmrToken = ${JSON.stringify(marker)};
          const check = () => {
            if (!window.__hmrAt && document.querySelector('h1')?.textContent.includes(${JSON.stringify(marker)}))
              window.__hmrAt = Date.now();
          };
          new MutationObserver(check).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
        })()`);
        const t0 = Date.now();
        editPage(fw.dir, ` ${marker}`);
        // Se a página recarregar inteira, o token some; aí o tempo é medido daqui (polling de 5 ms).
        const at = await waitFor(
          () =>
            page.evaluate(`window.__hmrAt || (window.__hmrToken !== ${JSON.stringify(marker)} && document.querySelector('h1')?.textContent.includes(${JSON.stringify(marker)}) ? -1 : null)`),
          { timeout: 15000, interval: 5 },
        );
        if (!at) throw new Error(`${key}: a tela não atualizou em 15 s (edição ${i + 1})`);
        const ms = at === -1 ? Date.now() - t0 : at - t0;
        if (at === -1) reloads++;
        if (i >= 0) {
          times.push(ms);
          push("hmr", key, ms);
        }
        await sleep(300);
      }
      extra.hmr[key] = { full_reloads: reloads, console_errors: page.errors.length };
      const st = stats(times);
      log(`   ${key}: mediana ${st.median} ms · mín ${st.min} · máx ${st.max} · recargas ${reloads}`);
    } finally {
      page.close();
      await server.stop();
      restorePages();
    }
  }
}

async function phaseDeploy() {
  for (let r = 0; r < ROUNDS; r++) {
    log(`==> deploy · rodada ${r + 1} de ${ROUNDS}`);
    for (const [key, fw] of order(r)) {
      restorePages();
      const d = fw.deploy;
      const art = join(WORK, `${key}-artifact`);
      const pkg = join(WORK, `${key}${TAR_EXT}`);
      const dest = join(WORK, `${key}-server`);
      rm(art, pkg, dest);
      fw.clean();
      const build = await d.build();
      let t0 = now();
      await d.assemble(art);
      const assemble = now() - t0;
      const st = dirStats(art);
      const pack = await run("tar", [...TAR_FLAG, "-cf", pkg, "-C", art, "."]);
      const tarBytes = statSync(pkg).size;
      rm(art);
      t0 = now();
      mkdirSync(dest);
      await run("tar", [...TAR_FLAG, "-xf", pkg, "-C", dest]);
      const extract = now() - t0;
      const p = port();
      const server = await d.start(dest, p);
      const start = server.ms;
      await server.stop();
      rm(pkg, dest);
      const total = assemble + pack + extract + start;
      push("deploy_build", key, build);
      push("deploy_assemble", key, assemble);
      push("deploy_pack", key, pack);
      push("deploy_extract", key, extract);
      push("deploy_start", key, start);
      push("deploy_total", key, total);
      push("deploy_total_with_build", key, total + build);
      push("artifact_mb", key, st.bytes / 1e6);
      push("artifact_files", key, st.files);
      push("artifact_tar_mb", key, tarBytes / 1e6);
      extra.artifacts[key] = { description: d.description, bytes: st.bytes, files: st.files, symlinks: st.symlinks, tar_bytes: tarBytes, compress: opts.compress };
      log(
        `   ${key}: build ${(build / 1000).toFixed(2)} s · montar ${assemble.toFixed(0)} ms · tar ${pack.toFixed(0)} ms · extrair ${extract.toFixed(0)} ms · subir ${start.toFixed(0)} ms · ` +
          `${(st.bytes / 1e6).toFixed(1)} MB em ${st.files} arquivo${st.files === 1 ? "" : "s"} (${(tarBytes / 1e6).toFixed(1)} MB empacotado)`,
      );
    }
  }
}

// ---------------------------------------------------------------- relatório

const METRICS = {
  build_clean: { label: "Build de produção limpo", unit: "ms" },
  rebuild: { label: "Rebuild depois de mudar uma linha", unit: "ms" },
  dev_start_cold: { label: "Dev: subida até o 1º 200 em / (caches de dev apagados)", unit: "ms" },
  dev_start_warm: { label: "Dev: subida até o 1º 200 em / (caches de dev mantidos)", unit: "ms" },
  dev_hydrated_cold: { label: "Dev: subida até a página hidratada no navegador (caches apagados)", unit: "ms" },
  dev_hydrated_warm: { label: "Dev: subida até a página hidratada no navegador (caches mantidos)", unit: "ms" },
  hmr: { label: "HMR: gravação do arquivo → tela atualizada", unit: "ms" },
  artifact_mb: { label: "Artefato de deploy: tamanho", unit: "MB" },
  artifact_files: { label: "Artefato de deploy: arquivos", unit: "arquivos" },
  artifact_tar_mb: { label: `Artefato de deploy: pacote (${opts.compress})`, unit: "MB" },
  deploy_build: { label: "Deploy: build limpo", unit: "ms" },
  deploy_assemble: { label: "Deploy: montar o artefato", unit: "ms" },
  deploy_pack: { label: "Deploy: empacotar (tar)", unit: "ms" },
  deploy_extract: { label: "Deploy: extrair numa pasta limpa", unit: "ms" },
  deploy_start: { label: "Deploy: iniciar até o 1º 200", unit: "ms" },
  deploy_total: { label: "Deploy: total sem o build (montar + tar + extrair + iniciar)", unit: "ms" },
  deploy_total_with_build: { label: "Deploy: total com o build", unit: "ms" },
};
const FW_LABEL = { oxact: "oxact", "oxact-binary": "oxact --binary", next: "Next.js", vinext: "Vinext", "react-router": "React Router" };

function meta(loadStart) {
  const v = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", cwd: ROOT }).trim();
    } catch {
      return null;
    }
  };
  return {
    date: new Date().toISOString(),
    cpu: cpus()[0]?.model,
    threads: cpus().length,
    memory_gib: Math.round(totalmem() / 2 ** 30),
    kernel: release(),
    load_start: loadStart,
    load_end: readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" "),
    commit: v("git", ["rev-parse", "--short", "HEAD"]),
    rounds: ROUNDS,
    hmr_edits: EDITS,
    compress: opts.compress,
    versions: {
      node: process.version,
      pnpm: v("corepack", ["pnpm", "--version"]),
      oxact: v(OXACT, ["--version"]),
      next: version(join(NEXT_DIR, "node_modules/next")),
      vinext: version(join(VX_DIR, "node_modules/vinext")),
      vite_vinext: version(join(VX_DIR, "node_modules/vite")),
      react_router: version(join(RR_DIR, "node_modules/react-router")),
      react_router_dev: version(join(RR_DIR, "node_modules/@react-router/dev")),
      vite: version(join(RS_DIR, "node_modules/vite")),
      vite_react_router: version(join(RR_DIR, "node_modules/vite")),
      react: version(join(RS_DIR, "node_modules/react")),
      chrome: extra.chromeVersion ?? null,
    },
  };
}

function report(loadStart) {
  const metrics = {};
  const rows = [];
  for (const [key, m] of Object.entries(METRICS)) {
    if (!samples[key]) continue;
    const frameworks = {};
    for (const [fw, xs] of Object.entries(samples[key])) {
      frameworks[fw] = stats(xs);
      rows.push({ metric: key, framework: fw, unit: m.unit, ...frameworks[fw], samples: undefined });
    }
    metrics[key] = { ...m, frameworks };
  }
  const json = { meta: meta(loadStart), metrics, rows: rows.map(({ samples, ...r }) => r), hmr: extra.hmr, artifacts: extra.artifacts };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "dev-latest.json"), JSON.stringify(json, null, 2) + "\n");

  const fmt = (x, unit) => {
    if (unit === "ms") return x >= 1000 ? `${(x / 1000).toFixed(2).replace(".", ",")} s` : `${Math.round(x)} ms`;
    if (unit === "MB") return `${x.toFixed(1).replace(".", ",")} MB`;
    return String(Math.round(x));
  };
  const cell = (s, unit) =>
    s.min === s.max ? fmt(s.median, unit) : `${fmt(s.median, unit)} (${fmt(s.min, unit)}–${fmt(s.max, unit)})`;
  const cols = ["oxact", "oxact-binary", "next", "vinext", "react-router"].filter((c) => rows.some((r) => r.framework === c));
  const M = json.meta;
  let md = `# Benchmark do ciclo de dev e deploy\n\n`;
  md += `${M.date.slice(0, 16).replace("T", " ")} UTC · ${M.cpu} (${M.threads} threads, ${M.memory_gib} GiB) · Linux ${M.kernel} · commit ${M.commit}\n\n`;
  md += `Node ${M.versions.node} · pnpm ${M.versions.pnpm} · ${M.versions.oxact} · Next.js ${M.versions.next} · Vinext ${M.versions.vinext} · React Router ${M.versions.react_router} · Vite ${M.versions.vite} · React ${M.versions.react}`;
  if (M.versions.chrome) md += ` · ${M.versions.chrome}`;
  md += `\n\nCarga média (1/5/15 min): ${M.load_start} no início, ${M.load_end} no fim. ${M.rounds} rodadas intercaladas (HMR: ${M.hmr_edits} edições). Mediana (mín–máx).\n\n`;
  md += `| Métrica | ${cols.map((c) => FW_LABEL[c]).join(" | ")} |\n|---|${cols.map(() => "---:").join("|")}|\n`;
  for (const [key, m] of Object.entries(metrics)) {
    md += `| ${m.label} | ${cols.map((c) => (m.frameworks[c] ? cell(m.frameworks[c], m.unit) : "—")).join(" | ")} |\n`;
  }
  md += `\nNas linhas de deploy e artefato, "oxact" é o executável de \`build --binary\`.\n\n## Artefatos de deploy\n\n`;
  for (const [k, a] of Object.entries(extra.artifacts)) {
    md += `- **${FW_LABEL[k]}**: ${a.description}. ${(a.bytes / 1e6).toFixed(1)} MB em ${a.files} arquivo${a.files === 1 ? "" : "s"}${a.symlinks ? ` e ${a.symlinks} links simbólicos` : ""}; ${(a.tar_bytes / 1e6).toFixed(1)} MB empacotado (${a.compress}).\n`;
  }
  if (Object.keys(extra.hmr).length) {
    md += `\n## HMR\n\n`;
    for (const [k, h] of Object.entries(extra.hmr)) {
      const s = metrics.hmr.frameworks[k];
      md += `- **${FW_LABEL[k]}**: mediana ${s.median} ms, p95 ${s.p95} ms, mín ${s.min}, máx ${s.max}; recargas completas: ${h.full_reloads}; erros no console: ${h.console_errors}.\n`;
    }
  }
  writeFileSync(join(OUT, "dev-latest.md"), md);
  log(`\n${md}`);
  log(`==> ${join(OUT, "dev-latest.json")} e dev-latest.md`);
}

// ---------------------------------------------------------------- main

const loadStart = readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ");
try {
  restorePages();
  // Páginas compartilhadas e a imagem da rota /imagem (que os builds importam).
  execFileSync("node", [join(B, "shared/preparar.mjs")]);
  if (!opts["no-setup"]) {
    log("==> preparando: cargo build e pnpm install");
    await run("cargo", ["build", "--release", "-q", "-p", "oxact-cli"]);
    await run("corepack", ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]);
  }
  if (!SKIP.has("build")) await phaseBuild();
  if (!SKIP.has("dev")) await phaseDev();
  if (!SKIP.has("hmr")) await phaseHmr();
  if (!SKIP.has("deploy")) await phaseDeploy();
  report(loadStart);
} finally {
  await stopAll();
  restorePages();
  rm(WORK);
}
process.exit(0);
