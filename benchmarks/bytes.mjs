#!/usr/bin/env node
// O que cada rota manda para o navegador: HTML, JS e CSS (cru, gzip 9 e brotli
// 11), e a imagem da rota /imagem (formato, bytes, tempo da 1ª resposta e do
// cache), em oxact (SSR e rsc: true), Next.js e Vinext.
//
// Uso: node benchmarks/bytes.mjs [rodadas da imagem=3]
//   Os apps já precisam estar buildados (benchmarks/run.sh faz isso; ou
//   `oxact build --app …`, `pnpm run build` no next-app e no vinext-app).
//   BENCH_OXACT   binário (padrão target/release/oxact; copie-o para fora do target/)
//   BENCH_ONLY        alvos: oxact oxact-rsc next vinext
//   CHROME            Chromium (padrão: o headless shell do Playwright)
//   PORT_BASE         porta inicial (padrão 3620)
//
// Para cada alvo e rota: um Chromium novo (cache vazio, 1280×800, DPR 1)
// abre a página e espera o `load` mais 1 s; os recursos vêm do Resource
// Timing. Os bytes comprimidos são calculados aqui sobre o corpo cru de cada
// arquivo (o que um CDN serviria), para não depender da compressão de cada
// servidor. "JS inline" é o texto dos <script> sem src (no Next e no Vinext,
// o payload RSC vai no HTML assim).
//
// Imagem: cada rodada sobe o servidor de novo com o cache de imagens vazio
// (Next: .next/cache/images); a 1ª resposta é a que o navegador recebe, do
// início do pedido ao fim do corpo; "do cache" é a mediana de 20 pedidos
// seguidos à mesma URL depois disso.
//
// Saída: benchmarks/results/bytes.json (lido por report.mjs, chave `bytes`).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { launch, sleep } from "../tests/smoke/cdp.mjs";

const root = resolve(import.meta.dirname, "..");
const B = join(root, "benchmarks");
const bin = process.env.BENCH_OXACT ?? join(root, "target/release/oxact");
const imageRounds = Number(process.argv[2] ?? 3);
let port = Number(process.env.PORT_BASE ?? 3620);
const only = (process.env.BENCH_ONLY ?? "oxact oxact-rsc next vinext").split(/\s+/).filter(Boolean);
const env = { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" };

const ROUTES = {
  "/leve": "página estática quase vazia",
  "/": "página pesada (tabela de 300 linhas), sem interação",
  "/interativa": "página com um contador (ilha interativa)",
  "/imagem": "capa de 2400×1600 (PNG de 7,1 MB) com o componente de imagem",
};
const FRAMEWORKS = {
  oxact: {
    label: "oxact",
    dir: join(B, "oxact-app"),
    routes: Object.keys(ROUTES),
    cmd: (p) => [bin, "start", "--dist", "dist", "--port", String(p), "--workers", "1"],
  },
  "oxact-rsc": {
    label: "oxact (rsc: true)",
    dir: join(B, "oxact-rsc-app"),
    routes: ["/leve", "/", "/interativa"],
    cmd: (p) => [bin, "start", "--dist", "dist", "--port", String(p), "--workers", "1"],
  },
  next: {
    label: "Next.js 16",
    dir: join(B, "next-app"),
    routes: Object.keys(ROUTES),
    cmd: (p) => ["node", "node_modules/next/dist/bin/next", "start", "-p", String(p)],
    clearImages: () => rmSync(join(B, "next-app/.next/cache/images"), { recursive: true, force: true }),
  },
  vinext: {
    label: "Vinext 1.4",
    dir: join(B, "vinext-app"),
    routes: Object.keys(ROUTES),
    cmd: (p) => ["node", "node_modules/vinext/dist/cli.js", "start", "-p", String(p)],
  },
};

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const pw = join(homedir(), ".cache/ms-playwright");
  if (existsSync(pw)) {
    for (const d of readdirSync(pw).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse()) {
      const p = join(pw, d, "chrome-headless-shell-linux64/chrome-headless-shell");
      if (existsSync(p)) return p;
    }
  }
  for (const p of ["/usr/bin/brave-browser", "/usr/bin/google-chrome", "/usr/bin/chromium"]) if (existsSync(p)) return p;
  throw new Error("nenhum Chromium encontrado; passe CHROME");
}
const chrome = findChrome();

async function start(fw) {
  const p = ++port;
  const [cmd, ...args] = fw.cmd(p);
  const child = spawn(cmd, args, { cwd: fw.dir, env, stdio: "ignore", detached: true });
  const base = `http://127.0.0.1:${p}`;
  for (let i = 0; i < 600; i++) {
    try {
      if ((await fetch(`${base}/leve`)).ok) break;
    } catch {}
    await sleep(20);
  }
  return {
    base,
    stop: async () => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      await new Promise((r) => (child.exitCode !== null ? r() : child.on("exit", r)));
    },
  };
}

const sizes = (buf) => ({
  raw: buf.length,
  gzip: gzipSync(buf, { level: 9 }).length,
  br: brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
});
const sum = (list) =>
  list.reduce((a, s) => ({ raw: a.raw + s.raw, gzip: a.gzip + s.gzip, br: a.br + s.br }), { raw: 0, gzip: 0, br: 0 });
const BROWSER_ACCEPT = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

/** Abre a rota num Chromium novo e devolve os recursos que ela baixou. */
async function visit(url) {
  const page = await launch(chrome, 9350);
  try {
    await page.send("Network.enable");
    await page.send("Network.setCacheDisabled", { cacheDisabled: true });
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.navigate(url);
    for (let t = 0; t < 600; t++) {
      if (await page.evaluate("document.readyState === 'complete'")) break;
      await sleep(25);
    }
    await sleep(1000);
    return await page.evaluate(`(() => ({
      inline: [...document.querySelectorAll("script:not([src])")].reduce((n, s) => n + new TextEncoder().encode(s.textContent).length, 0),
      // CSS inline no HTML (o oxact põe o CSS pequeno da rota num <style>).
      style: [...document.querySelectorAll("style")].map((s) => s.textContent).join("\\n"),
      resources: performance.getEntriesByType("resource").map((e) => ({
        name: e.name, initiator: e.initiatorType, transfer: e.transferSize, decoded: e.decodedBodySize,
        ms: e.responseEnd - e.startTime,
      })),
    }))()`);
  } finally {
    page.close();
  }
}

const kindOf = (r) =>
  /\.css(\?|$)/.test(r.name) ? "css" : /\.m?js(\?|$)/.test(r.name) || r.initiator === "script" ? "js"
    : r.initiator === "img" || /image|\.(png|jpe?g|webp|avif)(\?|$)/.test(r.name) ? "img" : "outros";

async function fetchBody(url, headers = {}) {
  const res = await fetch(url, { headers });
  return { buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") ?? "" };
}

const pages = [];
const images = [];
for (const key of only) {
  const fw = FRAMEWORKS[key];
  if (!fw) throw new Error(`alvo desconhecido: ${key}`);
  console.error(`==> ${key}`);
  // Bytes: um servidor só para todas as rotas.
  fw.clearImages?.();
  let server = await start(fw);
  let imageCold;
  for (const route of fw.routes) {
    const seen = await visit(server.base + route);
    const html = await fetchBody(server.base + route);
    const files = { js: [], css: [] };
    for (const r of seen.resources) {
      const kind = kindOf(r);
      if (kind === "js" || kind === "css") files[kind].push(sizes((await fetchBody(r.name)).buf));
    }
    pages.push({
      framework: key,
      route,
      html: sizes(html.buf),
      inlineScript: seen.inline,
      js: { ...sum(files.js), files: files.js.length },
      css: { ...sum(files.css), files: files.css.length },
      // <style> no HTML, já contado no HTML; somado ao CSS em `cssTotal`.
      inlineStyle: seen.style ? sizes(Buffer.from(seen.style)) : { raw: 0, gzip: 0, br: 0 },
    });
    pages.at(-1).cssTotal = sum([pages.at(-1).css, pages.at(-1).inlineStyle]);
    const last = pages.at(-1);
    console.error(`   ${route}: HTML ${last.html.br} B br · JS ${last.js.files} arquivos, ${last.js.br} B br · inline ${last.inlineScript} B · CSS ${last.css.br} B br (+${last.inlineStyle.br} B inline)`);
    if (route === "/imagem") imageCold = seen.resources.filter((r) => kindOf(r) === "img");
  }
  await server.stop();
  if (!imageCold?.length) continue;

  // Imagem: a URL que o navegador escolheu, em rodadas com o cache vazio.
  const url = imageCold[0].name;
  const width = Number(new URL(url).searchParams.get("w")) || null;
  const coldMs = [];
  let warmMs = 0;
  for (let r = 0; r < imageRounds; r++) {
    fw.clearImages?.();
    server = await start(fw);
    // A página primeiro (como no navegador), depois a imagem, cronometrada.
    await fetchBody(server.base + "/imagem");
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    let t0 = performance.now();
    await fetchBody(server.base + path, { accept: BROWSER_ACCEPT });
    coldMs.push(performance.now() - t0);
    const warm = [];
    for (let i = 0; i < 20; i++) {
      t0 = performance.now();
      await fetchBody(server.base + path, { accept: BROWSER_ACCEPT });
      warm.push(performance.now() - t0);
    }
    warm.sort((a, b) => a - b);
    warmMs = warm[10];
    if (r === imageRounds - 1) {
      const avif = await fetchBody(server.base + path, { accept: BROWSER_ACCEPT });
      const webp = await fetchBody(server.base + path, { accept: "image/webp,*/*" });
      images.push({
        framework: key,
        url: path,
        width,
        browser: { bytes: imageCold[0].transfer || imageCold[0].decoded, type: avif.type },
        avif: { bytes: avif.buf.length, type: avif.type },
        webp: { bytes: webp.buf.length, type: webp.type },
        coldMs: coldMs.map((x) => Math.round(x * 10) / 10),
        warmMs: Math.round(warmMs * 100) / 100,
        originalBytes: readFileSync(join(B, "results/.hero.png")).length,
        // A primeira visita, no navegador, do início do pedido ao fim do corpo.
        browserFirstMs: Math.round(imageCold[0].ms * 10) / 10,
      });
    }
    await server.stop();
  }
  const i = images.at(-1);
  console.error(`   imagem: ${i.avif.type} ${i.avif.bytes} B (w=${width}), 1ª ${i.coldMs.join("/")} ms, cache ${i.warmMs} ms`);
}

const chromeVersion = (() => {
  try {
    return execFileSync(chrome, ["--version"], { encoding: "utf8" }).trim();
  } catch {
    return chrome;
  }
})();
const out = {
  info: {
    date: new Date().toISOString().slice(0, 16) + "Z",
    load: readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" "),
    chrome: chromeVersion,
    viewport: "1280×800, DPR 1",
    compression: "gzip nível 9 e brotli q11 sobre o corpo cru",
  },
  frameworks: Object.fromEntries(only.map((k) => [k, FRAMEWORKS[k].label])),
  routes: ROUTES,
  pages,
  images,
};
writeFileSync(join(B, "results/bytes.json"), `${JSON.stringify(out, null, 2)}\n`);
console.error(`==> ${join(B, "results/bytes.json")}`);
process.exit(0);
