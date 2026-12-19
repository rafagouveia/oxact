// Gera um gráfico HTML autocontido a partir de results/latest.json.
// Uso: node benchmarks/chart.mjs <latest.json> <saída.html>
import { readFileSync, writeFileSync } from "node:fs";

const [input, output] = process.argv.slice(2);
const data = JSON.parse(readFileSync(input, "utf8"));
const { runs, meta, info } = data;

const SHORT = {
  oxact: "oxact",
  "oxact-rsc": "oxact (RSC)",
  "oxact-sem-compressao": "oxact (sem compressão)",
  next: "Next.js 16",
  vinext: "Vinext 1.4",
  "react-router": "React Router 8",
  node: "Node puro",
  bun: "Bun puro",
};
const REFERENCE = new Set(["node", "bun"]);
const many = Math.max(...runs.map((r) => r.procs));
const fmt = (n, d = 0) => n.toLocaleString("pt-BR", { maximumFractionDigits: d, minimumFractionDigits: d });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// Uma lista de barras horizontais. `rows`: { framework, value, text, tip }.
function bars(title, rows, { lowerIsBetter = false } = {}) {
  if (!rows.length) return "";
  const max = Math.max(...rows.map((r) => r.value)) || 1;
  const sorted = [...rows].sort((a, b) => (lowerIsBetter ? a.value - b.value : b.value - a.value));
  const items = sorted
    .map((r) => {
      const kind = r.framework.startsWith("oxact") ? "ours" : REFERENCE.has(r.framework) ? "ref" : "other";
      // Deixa espaço para o valor depois da barra mais longa.
      const pct = Math.max(0.6, (r.value / max) * 72);
      return `<div class="row" data-tip="${esc(r.tip)}">
        <span class="name">${SHORT[r.framework]}${REFERENCE.has(r.framework) ? '<span class="tag">ref.</span>' : ""}</span>
        <span class="track"><span class="bar ${kind}" style="width:${pct.toFixed(2)}%"></span><span class="val">${r.text}</span></span>
      </div>`;
    })
    .join("");
  return `<div class="panel"><div class="ptitle">${title}</div>${items}</div>`;
}

const runTip = (r) =>
  `${SHORT[r.framework]} · ${r.procs} núcleo(s)\n${fmt(r.rps)} req/s\np50 ${fmt(r.p50, 1)} ms · p99 ${fmt(r.p99, 1)} ms\n${fmt(r.kb, 1)} KB por resposta`;

function throughput(scenario, heading, note) {
  const pick = (procs) =>
    runs
      .filter((r) => r.scenario === scenario && r.procs === procs)
      .map((r) => ({ framework: r.framework, value: r.rps, text: fmt(r.rps), tip: runTip(r) }));
  const one = pick(1);
  const all = pick(many);
  if (!one.length && !all.length) return "";
  return `<section><h3>${heading}</h3><p class="sub">${note}</p><div class="grid">
    ${bars("1 núcleo", one)}${bars(`${many} núcleos`, all)}</div></section>`;
}

const latency = (() => {
  const rows = runs
    .filter((r) => r.scenario === "pesada" && r.procs === many)
    .map((r) => ({ framework: r.framework, value: r.p99, text: `${fmt(r.p99, r.p99 < 100 ? 1 : 0)} ms`, tip: runTip(r) }));
  const one = runs
    .filter((r) => r.scenario === "pesada" && r.procs === 1)
    .map((r) => ({ framework: r.framework, value: r.p99, text: `${fmt(r.p99, r.p99 < 100 ? 1 : 0)} ms`, tip: runTip(r) }));
  return `<section><h3>Latência p99 na página pesada</h3><p class="sub">Tempo da requisição mais lenta entre 100 (sem contar o 1% pior). Menor é melhor.</p>
    <div class="grid">${bars("1 núcleo", one, { lowerIsBetter: true })}${bars(`${many} núcleos`, rows, { lowerIsBetter: true })}</div></section>`;
})();

const resources = (() => {
  const metaTip = (m) => `${SHORT[m.framework]} · ${m.procs} núcleo(s)\nsubida ${fmt(m.startupMs)} ms\nmemória ${fmt(m.rssMb)} MB`;
  const mem = meta
    .filter((m) => m.procs === many)
    .map((m) => ({ framework: m.framework, value: m.rssMb, text: `${fmt(m.rssMb)} MB`, tip: metaTip(m) }));
  const boot = meta
    .filter((m) => m.procs === 1)
    .map((m) => ({ framework: m.framework, value: m.startupMs, text: `${fmt(m.startupMs)} ms`, tip: metaTip(m) }));
  return `<section><h3>Recursos</h3><p class="sub">Menor é melhor.</p><div class="grid">
    ${bars(`Memória após carga · ${many} núcleos`, mem, { lowerIsBetter: true })}
    ${bars("Subida até a 1ª resposta · 1 núcleo", boot, { lowerIsBetter: true })}</div></section>`;
})();

const html = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Benchmark SSR</title>
<style>
  :root {
    --c-ours: var(--chart-1, #2a78d6);
    --c-text: var(--foreground, #0b0b0b);
    --c-muted: var(--muted-foreground, #6b6a66);
    --c-track: color-mix(in srgb, var(--c-text) 6%, transparent);
    --c-other: color-mix(in srgb, var(--c-text) 42%, transparent);
    --c-ref: color-mix(in srgb, var(--c-text) 20%, transparent);
  }
  body { margin: 0; font-family: var(--font-sans, system-ui, sans-serif); color: var(--c-text); }
  .wrap { max-width: 1000px; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--c-muted); margin: 0 0 4px; }
  .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
  section { margin: 18px 0 0; }
  h3 { font-size: 14px; font-weight: 600; margin: 0; }
  .sub { font-size: 12px; color: var(--c-muted); margin: 2px 0 10px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px 28px; }
  .ptitle { font-size: 12px; color: var(--c-muted); margin-bottom: 6px; font-weight: 500; }
  .row { display: grid; grid-template-columns: 112px 1fr; align-items: center; gap: 8px; height: 26px; cursor: default; }
  .row:hover .bar { filter: brightness(1.12); }
  .name { font-size: 12px; white-space: nowrap; }
  .tag { font-size: 10px; color: var(--c-muted); margin-left: 4px; }
  .track { position: relative; height: 18px; display: flex; align-items: center; }
  .bar { height: 18px; border-radius: 0 4px 4px 0; flex: none; }
  .bar.ours { background: var(--c-ours); }
  .bar.other { background: var(--c-other); }
  .bar.ref { background: repeating-linear-gradient(135deg, var(--c-ref) 0 4px, color-mix(in srgb, var(--c-text) 10%, transparent) 4px 7px); }
  .val { font-size: 12px; font-variant-numeric: tabular-nums; margin-left: 6px; white-space: nowrap; color: var(--c-text); }
  .foot { font-size: 11px; color: var(--c-muted); margin-top: 18px; line-height: 1.5; }
  #tip { position: fixed; pointer-events: none; white-space: pre; font-size: 12px; line-height: 1.45;
    background: var(--popover, #fff); color: var(--popover-foreground, #111); border: 1px solid var(--border, #ddd);
    border-radius: var(--radius, 6px); padding: 6px 9px; box-shadow: 0 4px 14px rgb(0 0 0 / .15); display: none; z-index: 2; }
</style>
</head>
<body>
<div class="wrap">
  <div class="legend">
    <span><i style="background:var(--c-ours)"></i>oxact</span>
    <span><i style="background:var(--c-other)"></i>outros frameworks</span>
    <span><i style="background:repeating-linear-gradient(135deg, var(--c-ref) 0 3px, transparent 3px 5px)"></i>referência sem framework (só react-dom/server, sem hidratação)</span>
  </div>
  ${throughput("pesada", "Página pesada · requisições por segundo", "Tabela de 300 linhas renderizada a cada requisição. Maior é melhor.")}
  ${throughput("leve", "Página leve · requisições por segundo", "Página quase vazia: mede o custo fixo de cada framework por requisição. Maior é melhor.")}
  ${throughput("fragmento", "Cache de fragmento · requisições por segundo", "Página pesada com a tabela em &lt;Cached&gt;: a página é renderizada a cada requisição (funciona com sessão), a tabela vem do cache. Só oxact.")}
  ${throughput("cache", "Página em cache (ISR) · requisições por segundo", "A mesma página pesada servida do cache. Só oxact, Next e Vinext têm ISR. Maior é melhor.")}
  ${throughput("flight-pesada", "Payload RSC (Flight) da página pesada · requisições por segundo", "O que a navegação no cliente pede no modo Server Components: oxact com rsc: true, Next e Vinext (App Router). Maior é melhor.")}
  ${latency}
  ${resources}
  <p class="foot">${esc(info.cpu)} · ${info.threads} threads · ${info.connections} conexões keep-alive · ${info.duration}s por medição · Node ${esc(info.node)}${info.bun ? ` · Bun ${esc(info.bun)}` : ""} · ${esc(info.date)}<br>
  ${info.pinned ? `CPUs separadas: ${esc(info.pinned)}.` : "Gerador de carga na mesma máquina, dividindo a CPU."} Vários núcleos = cluster do Node (como o pm2) ou reusePort no Bun; o oxact usa um isolate por núcleo.</p>
</div>
<div id="tip"></div>
<script>
  const tip = document.getElementById("tip");
  document.querySelectorAll(".row").forEach((row) => {
    row.addEventListener("mousemove", (e) => {
      tip.textContent = row.dataset.tip;
      tip.style.display = "block";
      const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
      tip.style.left = x + "px";
      tip.style.top = e.clientY + 14 + "px";
    });
    row.addEventListener("mouseleave", () => (tip.style.display = "none"));
  });
</script>
</body>
</html>
`;
writeFileSync(output, html);
