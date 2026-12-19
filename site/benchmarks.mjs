// Seção de benchmarks da home: lê benchmarks/results/latest.json e dev-latest.json,
// monta as métricas e gera o HTML (que funciona sem JS; o home.js só troca abas,
// núcleos e concorrentes). Tolerante a dados faltando: uma métrica sem o
// oxact ou sem nenhum concorrente some, e um framework sem nenhuma medição
// some dos filtros. Formato aceito: ver site/README.md ("Benchmarks na home").
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Ordem dos alvos nas barras; os de PADRAO aparecem marcados. */
export const FRAMEWORKS = ["oxact", "next", "vinext", "react-router", "node", "bun"];
const PADRAO = new Set(["oxact", "next", "vinext"]);
export const GRUPOS = ["ssr", "cache", "recursos", "bytes", "rsc", "dev"];

// tipo "run": benchmarks/results/latest.json → runs[] (cenario, campo, por núcleos)
// tipo "meta": latest.json → meta[] (por núcleos)
// tipo "metrica": metrics[chave].frameworks[fw].median, em latest.json (fonte
// "latest") ou em dev-latest.json (fonte "dev")
export const METRICAS = [
  { id: "ssr-pesada", grupo: "ssr", tipo: "run", cenario: "pesada", campo: "rps", melhor: "maior", unid: "req/s" },
  { id: "ssr-leve", grupo: "ssr", tipo: "run", cenario: "leve", campo: "rps", melhor: "maior", unid: "req/s" },
  { id: "p99", grupo: "ssr", tipo: "run", cenario: "pesada", campo: "p99", melhor: "menor", unid: "ms" },
  { id: "streaming", grupo: "ssr", tipo: "metrica", fonte: "latest", chave: "streaming_ttfb_ms", melhor: "menor", unid: "ms" },
  { id: "isr", grupo: "cache", tipo: "run", cenario: "cache", campo: "rps", melhor: "maior", unid: "req/s" },
  { id: "isr-p99", grupo: "cache", tipo: "run", cenario: "cache", campo: "p99", melhor: "menor", unid: "ms" },
  { id: "ppr", grupo: "cache", tipo: "metrica", fonte: "latest", chave: "ppr_ttfb_ms", melhor: "menor", unid: "ms", semSuporte: { vinext: "ppr" } },
  { id: "fragmento", grupo: "cache", tipo: "run", cenario: "fragmento", campo: "rps", melhor: "maior", unid: "req/s" },
  { id: "memoria", grupo: "recursos", tipo: "meta", campo: "rssMb", melhor: "menor", unid: "MB" },
  { id: "subida", grupo: "recursos", tipo: "meta", campo: "startupMs", melhor: "menor", unid: "ms" },
  { id: "deploy-subida", grupo: "recursos", tipo: "metrica", fonte: "dev", chave: "deploy_start", melhor: "menor", unid: "ms" },
  { id: "js-estatica", grupo: "bytes", tipo: "metrica", fonte: "latest", chave: "js_kb_static", melhor: "menor", unid: "KB" },
  { id: "js-interativa", grupo: "bytes", tipo: "metrica", fonte: "latest", chave: "js_kb_interactive", melhor: "menor", unid: "KB" },
  { id: "css", grupo: "bytes", tipo: "metrica", fonte: "latest", chave: "css_kb", melhor: "menor", unid: "KB" },
  { id: "html", grupo: "bytes", tipo: "metrica", fonte: "latest", chave: "html_kb_heavy", melhor: "menor", unid: "KB" },
  { id: "imagem", grupo: "bytes", tipo: "metrica", fonte: "latest", chave: "image_kb", melhor: "menor", unid: "KB", semSuporte: { vinext: "imagem" } },
  { id: "rsc-pesada", grupo: "rsc", tipo: "run", cenario: "rsc-pesada", campo: "rps", melhor: "maior", unid: "req/s" },
  { id: "rsc-leve", grupo: "rsc", tipo: "run", cenario: "rsc-leve", campo: "rps", melhor: "maior", unid: "req/s" },
  { id: "flight-pesada", grupo: "rsc", tipo: "run", cenario: "flight-pesada", campo: "rps", melhor: "maior", unid: "req/s", nosso: "oxact-rsc" },
  { id: "flight-leve", grupo: "rsc", tipo: "run", cenario: "flight-leve", campo: "rps", melhor: "maior", unid: "req/s", nosso: "oxact-rsc" },
  { id: "rsc-isr", grupo: "rsc", tipo: "run", cenario: "rsc-cache", campo: "rps", melhor: "maior", unid: "req/s" },
  { id: "hmr", grupo: "dev", tipo: "metrica", fonte: "dev", chave: "hmr", melhor: "menor", unid: "ms" },
  { id: "dev-frio", grupo: "dev", tipo: "metrica", fonte: "dev", chave: "dev_hydrated_cold", melhor: "menor", unid: "ms" },
  { id: "build", grupo: "dev", tipo: "metrica", fonte: "dev", chave: "build_clean", melhor: "menor", unid: "ms" },
  { id: "rebuild", grupo: "dev", tipo: "metrica", fonte: "dev", chave: "rebuild", melhor: "menor", unid: "ms" },
  { id: "artefato", grupo: "dev", tipo: "metrica", fonte: "dev", chave: "artifact_tar_mb", melhor: "menor", unid: "MB" },
];
/** Números grandes no topo da seção (os que existirem), sempre contra o Next. */
const DESTAQUES = [["ssr-pesada", 1], ["isr", 1], ["memoria", "n"], ["js-estatica", 1]];

const lerJson = (arq) => (existsSync(arq) ? JSON.parse(readFileSync(arq, "utf8")) : null);
/** Mescla o exemplo (src/benchmarks-exemplo.json) nos dados: listas somam, objetos se fundem. */
function mesclar(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (a && b && typeof a === "object" && typeof b === "object") {
    const r = { ...a };
    for (const [k, v] of Object.entries(b)) r[k] = k in a ? mesclar(a[k], v) : v;
    return r;
  }
  return b ?? a;
}

/** Lê os resultados (e o exemplo, com --exemplo) e devolve as métricas com dados. */
export function carregar(raiz, { exemplo = false } = {}) {
  let latest = lerJson(join(raiz, "benchmarks", "results", "latest.json")) ?? { runs: [], meta: [], info: {} };
  let dev = lerJson(join(raiz, "benchmarks", "results", "dev-latest.json")) ?? { metrics: {}, meta: {} };
  if (exemplo) {
    const ex = lerJson(join(raiz, "site", "src", "benchmarks-exemplo.json"));
    latest = mesclar(latest, ex.latest ?? {});
    dev = mesclar(dev, ex.dev ?? {});
  }
  const runs = latest.runs ?? [], meta = latest.meta ?? [];
  const nucleos = Math.max(1, ...runs.map((r) => r.procs), ...meta.map((m) => m.procs));
  const metricas = [];
  for (const m of METRICAS) {
    const v = {};
    for (const fw of FRAMEWORKS) {
      let um, n;
      if (m.semSuporte?.[fw]) continue;
      const chaveFw = fw === "oxact" && m.nosso ? m.nosso : fw;
      if (m.tipo === "run") {
        const achar = (p) => runs.find((r) => r.scenario === m.cenario && r.framework === chaveFw && r.procs === p)?.[m.campo];
        um = achar(1); n = m.soUm ? undefined : achar(nucleos);
        if (m.soUm && um === undefined) um = achar(nucleos);
      } else if (m.tipo === "meta") {
        const achar = (p) => meta.find((x) => x.framework === fw && x.procs === p)?.[m.campo];
        um = achar(1); n = achar(nucleos);
      } else {
        const fonte = m.fonte === "dev" ? dev : latest;
        um = fonte.metrics?.[m.chave]?.frameworks?.[fw]?.median;
      }
      const ok = (x) => typeof x === "number" && Number.isFinite(x);
      if (ok(um) || ok(n)) v[fw] = { um: ok(um) ? um : null, n: ok(n) ? n : null };
    }
    const outros = Object.keys(v).filter((fw) => fw !== "oxact");
    if (!v.oxact || !outros.length) continue; // sem comparação, não aparece
    // "Sem suporte" só aparece se o alvo existe na rodada (em alguma outra métrica)
    m.na = Object.keys(m.semSuporte ?? {});
    metricas.push({ ...m, v, porNucleo: m.tipo !== "metrica" && Object.values(v).some((x) => x.n !== null) });
  }
  const presentes = FRAMEWORKS.filter((fw) => metricas.some((m) => m.v[fw]));
  for (const m of metricas) m.na = m.na.filter((fw) => presentes.includes(fw));
  return { latest, dev, metricas, nucleos, presentes };
}

// ───── Formatação (a mesma regra está no home.js) ─────
export function formatador(local) {
  const nf = (casas) => new Intl.NumberFormat(local, { minimumFractionDigits: casas, maximumFractionDigits: casas });
  const casas = (x) => (x >= 100 || Number.isInteger(x) ? 0 : x >= 10 ? 1 : x >= 1 ? 1 : 2);
  const valor = (x, unid) => {
    if (unid === "ms" && x >= 1000) return `${nf(2).format(x / 1000)} s`;
    if (unid === "MB" && x >= 1000) return `${nf(2).format(x / 1000)} GB`;
    return `${nf(casas(x)).format(x)} ${unid}`;
  };
  const vezes = (r) => `${nf(r >= 20 ? 0 : r < 1 ? 2 : 1).format(r)}×`;
  return { valor, vezes, n: (x, c = 0) => nf(c).format(x) };
}

/** Razão "quanto o oxact é melhor" (>1 = melhor) contra um valor. */
const razao = (m, nosso, outro) => (m.melhor === "maior" ? nosso / outro : nosso === 0 ? Infinity : outro / nosso);

/** Gera o HTML da seção: destaques, abas, cartões e "onde perde". */
export function renderizarBench(dados, T, local, ICONE) {
  const { metricas, nucleos, presentes, latest } = dados;
  const B = T.bench, F = formatador(local);
  const nome = (fw, m) => (fw === "oxact" && m?.grupo === "rsc" ? B.fw["oxact-rsc"] : B.fw[fw] ?? latest.names?.[fw] ?? fw);
  const val = (m, fw, modo) => { const x = m.v[fw]; if (!x) return null; return modo === "n" ? x.n ?? x.um : x.um ?? x.n; };

  // Destaques: contra o Next (ou o primeiro concorrente padrão que tiver o dado)
  const destaques = DESTAQUES.map(([id, modo]) => {
    const m = metricas.find((x) => x.id === id); if (!m) return "";
    const nosso = val(m, "oxact", modo);
    const alvo = ["next", "vinext"].find((fw) => val(m, fw, modo) !== null); if (!alvo || nosso === null) return "";
    const outro = val(m, alvo, modo), [titulo, frase] = B.destaques[id];
    const cond = (modo === "n" ? B.nN.replace("{n}", nucleos) : B.n1);
    if (id === "js-estatica" && nosso === 0)
      return `<div class="destaque-num"><strong class="num" data-contar="0">0<small>KB</small></strong><span>${titulo}</span><em>${frase.replace("{b}", F.valor(outro, m.unid)).replace("{fw}", nome(alvo))}</em></div>`;
    const r = razao(m, nosso, outro);
    return `<div class="destaque-num"><strong class="num" data-contar="${r.toFixed(r >= 20 ? 0 : 1)}">${F.vezes(r).replace("×", "<small>×</small>")}</strong><span>${titulo.replace("{fw}", nome(alvo))}</span><em>${frase.replace("{a}", F.valor(nosso, m.unid)).replace("{b}", F.valor(outro, m.unid)).replace("{fw}", nome(alvo))} · ${cond}</em></div>`;
  }).join("");

  // Selo de cada cartão: contra o melhor concorrente visível (com JS, recalculado)
  const selo = (m, modo, visiveis) => {
    const nosso = val(m, "oxact", modo); if (nosso === null) return "";
    let melhor = null;
    for (const fw of visiveis) {
      const x = val(m, fw, modo); if (fw === "oxact" || x === null) continue;
      if (!melhor || (m.melhor === "maior" ? x > melhor.x : x < melhor.x)) melhor = { fw, x };
    }
    if (!melhor) return "";
    const r = razao(m, nosso, melhor.x);
    if (nosso === 0 && m.melhor === "menor") return `<span class="selo-bm ganha">${ICONE("check")}${B.semJs}</span>`;
    if (r >= 1.05) return `<span class="selo-bm ganha">${ICONE("sobe")}${F.vezes(r)} ${B.vs} ${nome(melhor.fw)}</span>`;
    if (r <= 0.95) return `<span class="selo-bm perde">${ICONE("desce")}${F.vezes(r)} ${B.vs} ${nome(melhor.fw)}</span>`;
    return `<span class="selo-bm empata">${B.empate.replace("{fw}", nome(melhor.fw))}</span>`;
  };

  const cartao = (m) => {
    const [titulo, cond] = B.metricas[m.id] ?? [m.id, ""];
    const fws = FRAMEWORKS.filter((fw) => m.v[fw]);
    const visiveis = fws.filter((fw) => PADRAO.has(fw));
    const maximo = Math.max(...visiveis.map((fw) => val(m, fw, 1) ?? 0), 1e-9);
    const linhas = fws.map((fw) => {
      const x = val(m, fw, 1), xn = val(m, fw, "n");
      const v = x === null ? 0 : x / maximo;
      return `<li data-fw="${fw}"${fw === "oxact" ? ' class="nosso"' : ""}${PADRAO.has(fw) ? "" : " hidden"} data-um="${m.v[fw].um ?? ""}" data-n="${m.v[fw].n ?? ""}" style="--v:${v.toFixed(4)}"><span class="bm-nome">${nome(fw, m)}</span><span class="bm-trilho"><i></i></span><b class="num">${x === null ? "—" : F.valor(x, m.unid)}</b></li>`;
    }).join("") + m.na.map((fw, k) => `<li data-fw="${fw}" data-na${PADRAO.has(fw) ? "" : " hidden"}><span class="bm-nome">${nome(fw)}</span><span class="bm-trilho bm-vazio"></span><b>${B.na[m.semSuporte[fw]][0]}<sup>${k + 1}</sup></b></li>`).join("");
    // Um alvo desmarcado que é melhor aqui aparece numa linha (o home.js esconde quando ele é marcado)
    const ocultos = [];
    for (const modo of m.porNucleo ? [1, "n"] : [1]) {
      const nosso = val(m, "oxact", modo); if (nosso === null) continue;
      for (const fw of fws) {
        if (PADRAO.has(fw)) continue;
        const x = val(m, fw, modo);
        if (x !== null && razao(m, nosso, x) <= 0.95) ocultos.push(`<p class="bm-oculto" data-fw="${fw}" data-modo="${modo}"${modo === 1 ? "" : " hidden"}>${ICONE("desce")}<span>${B.oculto.replace("{fw}", nome(fw)).replace("{v}", F.valor(x, m.unid))}</span></p>`);
      }
    }
    const notas = ocultos.join("") + m.na.map((fw, k) => `<p class="bm-nota"><sup>${k + 1}</sup> ${B.na[m.semSuporte[fw]][1]}</p>`).join("");
    const sentido = m.melhor === "maior" ? B.maior : B.menor;
    return `<article class="bm" data-id="${m.id}" data-melhor="${m.melhor}" data-unid="${m.unid}"${m.porNucleo ? " data-por-nucleo" : ""}>
<div class="bm-topo"><h4>${titulo}</h4><span class="bm-selo">${selo(m, 1, visiveis)}</span></div>
<p class="bm-cond">${cond}</p>
<ul class="bm-barras">${linhas}</ul>${notas}
<p class="bm-sentido">${m.unid} · ${sentido}${m.porNucleo ? ` · <span class="bm-modo">${B.n1}</span>` : ""}</p>
</article>`;
  };

  const grupos = GRUPOS.filter((g) => metricas.some((m) => m.grupo === g));
  const abas = grupos.map((g, i) => `<button type="button" role="tab" id="aba-${g}" aria-controls="painel-${g}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${B.grupos[g][0]}</button>`).join("");
  const paineis = grupos.map((g, i) => `<div class="bm-painel" role="tabpanel" id="painel-${g}" aria-labelledby="aba-${g}" data-grupo="${g}"${i === 0 ? "" : " data-oculto"}>
<h3 class="bm-grupo">${B.grupos[g][0]}<span>${B.grupos[g][1]}</span></h3>${B.intro?.[g] ? `<p class="bm-intro">${ICONE("info")}<span>${B.intro[g]}</span></p>` : ""}
<div class="bm-grade">${metricas.filter((m) => m.grupo === g).map(cartao).join("")}</div></div>`).join("");
  const filtros = presentes.filter((fw) => fw !== "oxact").map((fw) => `<button type="button" data-fw="${fw}" aria-pressed="${PADRAO.has(fw)}"><i></i>${nome(fw)}</button>`).join("");

  // Onde perde: todos os alvos, com 1 núcleo e com todos
  const perdas = [];
  for (const m of metricas) {
    const modos = m.porNucleo ? [1, "n"] : [1];
    const itens = [];
    for (const modo of modos) {
      const nosso = val(m, "oxact", modo); if (nosso === null) continue;
      for (const fw of FRAMEWORKS) {
        if (fw === "oxact") continue;
        const x = val(m, fw, modo); if (x === null) continue;
        const rz = razao(m, nosso, x);
        // perde: ≤ 0,95×; quase empata: até 1,10× (fora o empate exato, como o CSS igual nos quatro)
        if (rz <= 1.1 && Math.abs(rz - 1) >= 0.01) itens.push({ fw, x, nosso, modo, perde: rz <= 0.95 });
      }
    }
    if (!itens.length) continue;
    const [titulo] = B.metricas[m.id] ?? [m.id];
    const porModo = new Map();
    for (const it of itens) { if (!porModo.has(it.modo)) porModo.set(it.modo, []); porModo.get(it.modo).push(it); }
    const detalhes = [...porModo].map(([modo, lista]) => `<span class="num">${m.porNucleo ? `<i>${modo === "n" ? B.nN.replace("{n}", nucleos) : B.n1}</i>` : ""}${nome("oxact", m)} ${F.valor(lista[0].nosso, m.unid)} · ${lista.map((it) => `${nome(it.fw)} ${F.valor(it.x, m.unid)}`).join(" · ")}</span>`).join("");
    const perde = itens.some((it) => it.perde);
    perdas.push(`<li class="${perde ? "perde" : "quase"}"><b>${titulo}<em>${perde ? B.tagPerde : B.tagQuase}</em></b>${detalhes}${B.notas[m.id] ? `<p>${B.notas[m.id]}</p>` : ""}</li>`);
  }

  // Server Components: o rsc: true contra o SSR simples dos outros (não aparece como
  // métrica porque os modelos são diferentes, mas é onde a vantagem quase some)
  const run = (c, fw) => (latest.runs ?? []).find((x) => x.scenario === c && x.framework === fw && x.procs === 1)?.rps;
  const rsc = run("pesada", "oxact-rsc"), ssr = run("pesada", "oxact"), nx = run("pesada", "next");
  if (rsc && ssr && nx && B.rsc) {
    const simples = ["react-router", "node"].map((fw) => [fw, run("pesada", fw)]).filter(([, v]) => v);
    const det = `<span class="num"><i>${B.n1}</i>${nome("oxact-rsc")} ${F.valor(rsc, "req/s")} · ${nome("next")} ${F.valor(nx, "req/s")}${simples.map(([fw, v]) => ` · ${nome(fw)} ${F.valor(v, "req/s")}`).join("")} · ${B.rsc.ssr} ${F.valor(ssr, "req/s")}</span>`;
    const nota = B.rsc.nota.replace("{xn}", F.vezes(rsc / nx)).replace("{xs}", F.vezes(ssr / rsc)).replace("{xr}", simples.length ? F.vezes(rsc / Math.max(...simples.map(([, v]) => v))) : "");
    perdas.unshift(`<li class="${simples.some(([, v]) => v > rsc) ? "perde" : "quase"}"><b>${B.rsc.titulo}<em>${simples.some(([, v]) => v > rsc) ? B.tagPerde : B.tagQuase}</em></b>${det}<p>${nota}</p></li>`);
  }

  const info = latest.info ?? {};
  const data = info.date ? new Date(info.date.replace(/T(\d\d:\d\d)Z$/, "T$1:00Z")).toLocaleDateString(local, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "";
  const ressalva = B.ressalva.replace("{cpu}", (info.cpu ?? "").replace(/ \d+-Core Processor$/, "")).replace("{r}", info.rounds ?? "").replace("{data}", data);
  return {
    data,
    html: `<div class="destaques-num">${destaques}</div>
<div class="bm-controles">
  <div class="segmentos bm-abas" role="tablist" aria-label="${B.cenarios}">${abas}</div>
  <div class="bm-opcoes">
    <div class="segmentos bm-nucleos" role="group" aria-label="${B.nucleos}"><button type="button" data-modo="1" aria-pressed="true">${B.n1}</button><button type="button" data-modo="n" aria-pressed="false">${B.nN.replace("{n}", nucleos)}</button></div>
    <div class="bm-filtros" role="group" aria-label="${B.comparar}"><span>${B.comparar}</span>${filtros}</div>
  </div>
</div>
<div class="bm-paineis">${paineis}</div>
<p class="bm-legenda">${B.legenda}</p>
${perdas.length ? `<div class="perdas"><h3>${ICONE("info")}${B.perde_titulo}</h3><p>${B.perde_sub}</p><ul>${perdas.join("")}</ul></div>` : ""}
<p class="ressalva">${ressalva} <a href="docs/benchmarks">${B.link} ${ICONE("seta")}</a></p>`,
    resumo: `${metricas.length} métricas, ${presentes.join("/")}`,
  };
}
