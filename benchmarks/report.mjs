// Gera latest.md e latest.json a partir do raw.tsv de benchmarks/run.sh.
// Uso: node benchmarks/report.mjs <raw.tsv> <pasta de saída> [--assert]
//
// Esquema do latest.json (chaves que o site/gerar.mjs lê: info.date, info.cpu,
// info.rounds, runs[] e meta[]; não mude o formato delas):
//   info       { date, cpu, threads, connections, duration, rounds, load, load_end,
//                node, bun?, one_core, pinned? } (strings, como no raw.tsv)
//   runs[]     { scenario, framework, procs, rps, p50, p99, max, kb, errors, samples[] }
//              uma linha por cenário × alvo × núcleos (mediana das rodadas por req/s).
//              framework: oxact, oxact-rsc, oxact-sem-compressao, next,
//              vinext, react-router, node, bun. scenario: as chaves de `scenarios`.
//   meta[]     { framework, procs, startupMs, rssMb } subida até o 1º 200 e RSS da
//              árvore de processos depois da página pesada.
//   names, scenarios  rótulos legíveis das chaves acima.
// Chaves novas (rodada de 22/11), presentes quando o arquivo de origem existe:
//   bytes      de results/bytes.json (benchmarks/bytes.mjs): o que cada rota manda.
//              { info, frameworks: {fw: rótulo}, routes: {rota: descrição},
//                pages[]: { framework, route, html: {raw, gzip, br}, inlineScript,
//                           js: {raw, gzip, br, files}, css: {raw, gzip, br, files} },
//                images[]: { framework, url, width, avif: {bytes, type}, webp: {bytes, type},
//                            browser: {bytes, type}, coldMs[], warmMs, originalBytes } }
//              bytes em bytes; gzip nível 9 e brotli q11 calculados aqui sobre o
//              corpo cru (o que um CDN serviria), não o que o servidor comprimiu.
//   ppr        de results/ppr.json (benchmarks/ppr.mjs): { info, rows[]: { target,
//              framework, scenario, mode, ttfb_p50, ttfb_p99, total_p50, total_p99,
//              rps, cpu_ms_per_req, rounds } } (ms; mediana das rodadas).
//   websocket  de results/ws.json (benchmarks/ws.mjs, só oxact): { info,
//              idle: {connections, openPerSec, kibPerConnection, answered, sampled},
//              echo: {msgsPerSec, serverCpuPct}, fanout: {deliveriesPerSec, subscribers,
//              serverCpuPct}, sse: {clients, eventsPerSec, serverCpuPct} }
//   metrics    mesmo formato do dev-latest.json: { chave: { label, unit, frameworks:
//              { fw: { median } } } }, fw em oxact, next, vinext. Chaves:
//              js_kb_static, js_kb_interactive, css_kb, html_kb_heavy, image_kb (KB,
//              brotli), image_first_ms, ppr_ttfb_ms, streaming_ttfb_ms (ms).
//   runs com scenario rsc-pesada, rsc-leve, rsc-cache: cópias para comparar o modo
//              Server Components (framework "oxact" = o oxact-rsc, com
//              source: "oxact-rsc"; next e vinext = as linhas pesada/leve/cache).
//   ratios[]   { scenario, procs, ours, other, ratio } req/s de um oxact (ours:
//              oxact ou oxact-rsc) sobre o outro alvo.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [rawPath, outDir, flag] = process.argv.slice(2);
const lines = readFileSync(rawPath, "utf8").trim().split("\n").map((l) => l.split("\t"));

const NAMES = {
  oxact: "oxact",
  "oxact-sem-compressao": "oxact (--compression off)",
  "oxact-rsc": "oxact (rsc: true)",
  next: "Next.js 16",
  vinext: "Vinext 1.4",
  "react-router": "React Router 8",
  node: "Node puro (react-dom/server)",
  bun: "Bun puro (react-dom/server)",
};
const SCENARIOS = {
  pesada: "Página pesada (tabela de 300 linhas, SSR a cada requisição)",
  leve: "Página leve (custo fixo do framework)",
  cache: "Página pesada em cache (ISR)",
  fragmento: "Página pesada com a tabela em cache de fragmento (<Cached>), página renderizada a cada requisição",
  "pesada-navegador": "Página pesada com o Accept-Encoding de um navegador (gzip, deflate, br, zstd)",
  "leve-navegador": "Página leve com o Accept-Encoding de um navegador",
  "pesada-zstd": "Página pesada pedindo zstd",
  "pesada-gzip": "Página pesada pedindo gzip",
  "flight-pesada": "Payload RSC (Flight) da página pesada, o que a navegação no cliente pede",
  "flight-leve": "Payload RSC (Flight) da página leve",
  // Cópias para o site: o modo Server Components de cada um lado a lado.
  "rsc-pesada": "Página pesada com Server Components (oxact rsc: true, App Router no Next e no Vinext)",
  "rsc-leve": "Página leve com Server Components",
  "rsc-cache": "Página pesada com Server Components, em cache (ISR)",
};
const ALIASES = new Set(["rsc-pesada", "rsc-leve", "rsc-cache"]);

const info = {};
const allRuns = [];
const allMeta = [];
for (const [kind, ...f] of lines) {
  if (kind === "info") info[f[0]] = f[1];
  if (kind === "run") {
    const [scenario, framework, procs, rps, p50, p99, max, kb, errors] = f;
    allRuns.push({ scenario, framework, procs: +procs, rps: +rps, p50: +p50, p99: +p99, max: +max, kb: +kb, errors: +errors });
  }
  if (kind === "meta") {
    const [framework, procs, startupMs, rssMb] = f;
    allMeta.push({ framework, procs: +procs, startupMs: +startupMs, rssMb: +rssMb });
  }
}

// Com várias rodadas (BENCH_ROUNDS), cada alvo vira a medição mediana por
// req/s (latências da mesma medição); recursos pela mediana de cada coluna.
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
const groupBy = (items, key) => {
  const groups = new Map();
  for (const item of items) {
    const k = key(item);
    groups.set(k, [...(groups.get(k) ?? []), item]);
  }
  return [...groups.values()];
};
const runs = groupBy(allRuns, (r) => `${r.scenario}|${r.framework}|${r.procs}`).map((group) => {
  const sorted = [...group].sort((a, b) => a.rps - b.rps);
  return { ...sorted[Math.floor((sorted.length - 1) / 2)], samples: group.map((r) => r.rps) };
});
const meta = groupBy(allMeta, (m) => `${m.framework}|${m.procs}`).map((group) => ({
  framework: group[0].framework,
  procs: group[0].procs,
  startupMs: median(group.map((m) => m.startupMs)),
  rssMb: median(group.map((m) => m.rssMb)),
}));

// rsc-*: o oxact-rsc aparece como "oxact"; Next e Vinext já são App Router.
for (const r of [...runs]) {
  if (!["pesada", "leve", "cache"].includes(r.scenario)) continue;
  if (r.framework === "oxact-rsc") runs.push({ ...r, scenario: `rsc-${r.scenario}`, framework: "oxact", source: "oxact-rsc" });
  if (r.framework === "next" || r.framework === "vinext") runs.push({ ...r, scenario: `rsc-${r.scenario}` });
}

const label = (r) => `${NAMES[r.framework]} · ${r.procs === 1 ? "1 núcleo" : `${r.procs} núcleos`}`;
const find = (scenario, framework, procs) =>
  runs.find((r) => r.scenario === scenario && r.framework === framework && r.procs === procs);
const fmt = (n, d = 0) => n.toLocaleString("pt-BR", { maximumFractionDigits: d, minimumFractionDigits: d });
const many = Math.max(...runs.map((r) => r.procs));

const md = [];
md.push("# Benchmark comparativo de SSR", "");
md.push(`- Data: ${info.date}`);
md.push(`- CPU: ${info.cpu} (${info.threads} threads), load average no início: ${info.load}${info.load_end ? `, no fim: ${info.load_end}` : ""}`);
md.push(`- Carga: ${info.connections} conexões keep-alive, ${info.duration}s (+3s de aquecimento), gerador na mesma máquina`);
if (+info.rounds > 1) md.push(`- ${info.rounds} rodadas intercaladas de todos os alvos; cada linha é a medição mediana`);
md.push(`- Node ${info.node}${info.bun ? `, Bun ${info.bun}` : ""}`);
if (info.pinned) md.push(`- CPUs separadas: ${info.pinned}`);
md.push("- Frameworks com a configuração de produção padrão; vários núcleos = cluster do Node (como pm2) ou `reusePort` no Bun", "");

const ratios = [];
const OTHERS = ["next", "vinext", "react-router", "node", "bun"];
for (const [scenario, title] of Object.entries(SCENARIOS)) {
  if (ALIASES.has(scenario)) continue;
  const rows = runs.filter((r) => r.scenario === scenario);
  if (!rows.length) continue;
  md.push(`## ${title}`, "");
  md.push("| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |", "|---|---:|---:|---:|---:|---:|");
  for (const r of [...rows].sort((a, b) => a.procs - b.procs || b.rps - a.rps)) {
    md.push(`| ${label(r)} | ${fmt(r.rps)} | ${fmt(r.p50, 2)} | ${fmt(r.p99, 2)} | ${fmt(r.kb, 1)} | ${r.errors} |`);
  }
  md.push("");
  for (const procs of [1, many]) {
    // O modo RSC do oxact é o comparável ao App Router do Next e do Vinext.
    for (const mine of ["oxact", "oxact-rsc"]) {
      const ours = find(scenario, mine, procs);
      for (const other of OTHERS) {
        const theirs = find(scenario, other, procs);
        if (ours && theirs) ratios.push({ scenario, procs, ours: mine, other, ratio: ours.rps / theirs.rps });
      }
    }
  }
}

if (ratios.length) {
  md.push("## oxact em relação aos outros (req/s)", "");
  md.push("| oxact | Cenário | Núcleos | vs Next.js | vs Vinext | vs React Router | vs Node puro | vs Bun puro |", "|---|---|---:|---:|---:|---:|---:|---:|");
  for (const mine of ["oxact", "oxact-rsc"]) {
    for (const scenario of Object.keys(SCENARIOS).filter((k) => !ALIASES.has(k))) {
      for (const procs of [1, many]) {
        const get = (o) => ratios.find((x) => x.ours === mine && x.scenario === scenario && x.procs === procs && x.other === o);
        const cells = OTHERS.map((o) => (get(o) ? `${fmt(get(o).ratio, 2)}×` : "—"));
        if (cells.some((c) => c !== "—")) md.push(`| ${mine === "oxact" ? "SSR" : "RSC"} | ${scenario} | ${procs} | ${cells.join(" | ")} |`);
      }
    }
  }
  md.push("");
}

if (meta.length) {
  md.push("## Recursos", "");
  md.push("| Alvo | subida até o 1º 200 (ms) | memória após carga (MB) |", "|---|---:|---:|");
  for (const m of [...meta].sort((a, b) => a.procs - b.procs || a.rssMb - b.rssMb)) {
    md.push(`| ${label(m)} | ${fmt(m.startupMs)} | ${fmt(m.rssMb)} |`);
  }
  md.push("");
}

// Cenários medidos por outros scripts (bytes.mjs, ppr.mjs, ws.mjs).
const readJson = (name) => {
  try {
    return JSON.parse(readFileSync(join(outDir, name), "utf8"));
  } catch {
    return undefined;
  }
};
const bytes = readJson("bytes.json");
const ppr = readJson("ppr.json");
const websocket = readJson("ws.json");
const kb = (b) => fmt(b / 1024, 1);
if (bytes) {
  md.push("## Bytes por rota (o que o navegador baixa)", "");
  md.push(`Medido em ${bytes.info.date} (${bytes.info.chrome}). gzip 9 e brotli 11 calculados sobre o corpo cru. KB.`, "");
  md.push("| Rota | Alvo | HTML br | JS (arquivos) | JS br | JS inline no HTML | CSS br |", "|---|---|---:|---:|---:|---:|---:|");
  for (const p of bytes.pages) {
    md.push(`| ${p.route} | ${bytes.frameworks[p.framework]} | ${kb(p.html.br)} | ${p.js.files} | ${kb(p.js.br)} | ${kb(p.inlineScript)} | ${kb(p.css.br)} |`);
  }
  md.push("");
  if (bytes.images?.length) {
    md.push("| Imagem /imagem (1280×800) | formato baixado | KB baixados | 1ª resposta (ms) | do cache (ms) |", "|---|---|---:|---:|---:|");
    for (const i of bytes.images) {
      md.push(`| ${bytes.frameworks[i.framework]} | ${i.browser.type} (w=${i.width}) | ${kb(i.browser.bytes)} | ${fmt(median(i.coldMs), 1)} | ${fmt(i.warmMs, 2)} |`);
    }
    md.push("");
  }
}
if (ppr) {
  md.push("## PPR e streaming (shell pesado, buraco de 50 ms)", "");
  md.push("| Alvo | Cenário | Modo | TTFB p50 | TTFB p99 | Completo p50 | req/s | CPU/req (ms) |", "|---|---|---|---:|---:|---:|---:|---:|");
  for (const r of ppr.rows) {
    md.push(`| ${r.target} | ${r.scenario} | ${r.mode} | ${fmt(r.ttfb_p50, 2)} | ${fmt(r.ttfb_p99, 2)} | ${fmt(r.total_p50, 1)} | ${r.rps ? fmt(r.rps) : "—"} | ${r.cpu_ms_per_req ? fmt(r.cpu_ms_per_req, 2) : "—"} |`);
  }
  md.push("");
}
if (websocket) {
  const w = websocket;
  md.push("## WebSocket e SSE (só oxact, 1 isolate)", "");
  md.push(`- ${fmt(w.idle.connections)} conexões paradas: ${fmt(w.idle.kibPerConnection, 1)} KiB cada, ${fmt(w.idle.openPerSec)} aberturas/s, ${w.idle.answered}/${w.idle.sampled} da amostra responderam`);
  md.push(`- Eco: ${fmt(w.echo.msgsPerSec)} mensagens/s (CPU do servidor ${fmt(w.echo.serverCpuPct)}%)`);
  md.push(`- Fan-out: ${fmt(w.fanout.deliveriesPerSec)} entregas/s para ${fmt(w.fanout.subscribers)} inscritos (CPU ${fmt(w.fanout.serverCpuPct)}%)`);
  if (w.sse) md.push(`- SSE: ${fmt(w.sse.eventsPerSec)} eventos/s para ${fmt(w.sse.clients)} clientes (CPU ${fmt(w.sse.serverCpuPct)}%)`);
  md.push("");
}

md.push("## Como ler", "");
if (info.one_core) md.push(`- Linhas de 1 núcleo: cada servidor preso a uma CPU (${info.one_core}), com todas as suas threads (HTTP, GC, libuv).`);
md.push("- Next.js e Vinext usam o App Router (Server Components); o comparável no oxact é o `oxact (rsc: true)`. O `oxact` padrão é SSR com hidratação, sem Flight.");
md.push("- Node e Bun puros só chamam `react-dom/server`: sem roteador, sem hidratação, sem JS no cliente.");
md.push("  São o teto do que o runtime JS faz sozinho, não frameworks.");
md.push("- O React Router usa o `react-router-serve` padrão, que registra cada requisição no log.");
md.push(info.pinned ? "- Servidores e gerador de carga em núcleos separados." : "- O gerador de carga divide a CPU com os servidores; compare as razões, não os absolutos.");
md.push("- Reproduza com `benchmarks/run.sh`.");

writeFileSync(join(outDir, "latest.md"), `${md.join("\n")}\n`);
// metrics: o mesmo formato do dev-latest.json (metrics[chave].frameworks[fw].median),
// para o site. Bytes em KB (brotli 11), tempos em ms.
const metrics = {};
const metric = (key, label, unit, values) => {
  const frameworks = {};
  for (const [fw, v] of Object.entries(values)) if (Number.isFinite(v)) frameworks[fw] = { median: Math.round(v * 100) / 100 };
  if (Object.keys(frameworks).length) metrics[key] = { label, unit, frameworks };
};
const MAIN = ["oxact", "next", "vinext"];
if (bytes) {
  const page = (fw, route) => bytes.pages.find((p) => p.framework === fw && p.route === route);
  const per = (route, f) => Object.fromEntries(MAIN.map((fw) => [fw, page(fw, route) ? f(page(fw, route)) / 1024 : undefined]));
  metric("js_kb_static", "JS na página estática (/leve), brotli", "KB", per("/leve", (p) => p.js.br));
  metric("js_kb_interactive", "JS na página com um contador (/interativa), brotli", "KB", per("/interativa", (p) => p.js.br));
  metric("css_kb", "CSS da rota /interativa (inline + arquivos), brotli", "KB", per("/interativa", (p) => (p.cssTotal ?? p.css).br));
  metric("html_kb_heavy", "HTML da página pesada, brotli (inclui o payload RSC inline no Next e no Vinext)", "KB", per("/", (p) => p.html.br));
  const img = (fw) => bytes.images?.find((i) => i.framework === fw);
  metric("image_kb", "Capa de 2400×1600 baixada em 1280×800 (formato pelo Accept do navegador)", "KB", Object.fromEntries(MAIN.map((fw) => [fw, img(fw) ? img(fw).browser.bytes / 1024 : undefined])));
  metric("image_first_ms", "Imagem: 1ª resposta com o cache de imagens vazio", "ms", Object.fromEntries(MAIN.map((fw) => [fw, img(fw) ? median(img(fw).coldMs) : undefined])));
}
if (ppr) {
  const row = (fw, scenario, mode) => ppr.rows.find((r) => r.framework === fw && r.scenario === scenario && r.mode === mode);
  metric("ppr_ttfb_ms", "PPR: TTFB p50 em série (Vinext não tem PPR)", "ms", Object.fromEntries(MAIN.map((fw) => [fw, row(fw, "ppr", "serie")?.ttfb_p50])));
  metric("streaming_ttfb_ms", "SSR com streaming: TTFB p50 em série", "ms", Object.fromEntries(MAIN.map((fw) => [fw, row(fw, "ssr", "serie")?.ttfb_p50])));
}
const extras = Object.fromEntries(Object.entries({ metrics: Object.keys(metrics).length ? metrics : undefined, bytes, ppr, websocket }).filter(([, v]) => v));
writeFileSync(join(outDir, "latest.json"), `${JSON.stringify({ info, runs, meta, names: NAMES, scenarios: SCENARIOS, ratios, ...extras }, null, 2)}\n`);
console.log(md.join("\n"));

// Orçamento (ADR-0005): por núcleo, o oxact deve render >= 1,5x o Next.
if (flag === "--assert") {
  const r = ratios.find((x) => x.ours === "oxact" && x.scenario === "pesada" && x.procs === 1 && x.other === "next");
  if (!r) throw new Error("sem dados de oxact e Next para o orçamento");
  console.log(`razão por núcleo: ${r.ratio.toFixed(2)}x`);
  if (r.ratio < 1.5) {
    console.error("FALHOU: abaixo do orçamento de 1,5x");
    process.exit(1);
  }
}
