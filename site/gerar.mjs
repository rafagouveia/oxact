// Gera o site (pt-BR e inglês) a partir de src/:
//   src/index.html + src/i18n/home.json + benchmarks → index.html e en/index.html (seção de benchmarks)
//   src/docs/*.md (pt) e src/docs/en/*.md (en)      → docs/*.html e en/docs/*.html (+ busca.json)
// Rode de novo depois de editar textos, a documentação ou depois de um benchmark novo.
// Uso: node site/gerar.mjs
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapar, realcar } from "./assets/realce.mjs";
import { definirIdioma, lerCabecalho, renderizar } from "./markdown.mjs";

const aqui = import.meta.dirname;
const ler = (...p) => readFileSync(join(aqui, ...p), "utf8");
const ICONE = (n) => `<svg class="ic" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const IDIOMAS = ["pt", "en"];

/** <template data-realce="tsx">código</template> → bloco com realce. */
const realcarModelos = (html) => html.replace(/<template data-realce="(\w+)"([^>]*)>\n?([\s\S]*?)\n?<\/template>/g,
  (_, lang, attrs, codigo) => `<pre${attrs}><code class="lang-${lang}">${realcar(codigo.replace(/^\n/, ""), lang)}</code></pre>`);

/** Troca {{chave}} pelos valores; falha se sobrar alguma chave sem valor. */
function preencher(modelo, valores, onde) {
  let html = modelo;
  for (let volta = 0; volta < 3; volta++) html = html.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in valores ? valores[k] : m));
  const sobra = html.match(/\{\{\w+\}\}/g);
  if (sobra) throw new Error(`${onde}: sem texto para ${[...new Set(sobra)].join(", ")}`);
  return html;
}

// ───────────── Página inicial ─────────────
const transcript = {};
for (const l of IDIOMAS) {
  const base = join(aqui, "assets", "video", "oxact-film-" + l);
  for (const ext of [".mp4", ".vtt", "-capa.jpg"]) {
    if (!existsSync(base+ext)) throw new Error("Falta " + base + ext);
  }
  const cues = readFileSync(base + ".vtt","utf8").split("\n").filter(t => t && t !== "WEBVTT" && !t.includes("-->"));
  transcript[l] = "<p>" + escapar(cues.join(" ")) + "</p>";
}
// Medianas da rodada 2. A mesma tabela alimenta a documentação e a home.
const interactive = JSON.parse(ler("src", "interactive.json"));
function results(lang, mode) {
  const format = (v, digits) => v.toLocaleString(lang === "en" ? "en-US" : "pt-BR",
    { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const rows = interactive[mode].map(([name, rps, tail, rss, js]) =>
    `<tr><th scope="row">${escapar(name)}</th><td>${rps}</td><td>${format(tail, 2)}</td><td>${format(rss, 1)}</td><td>${format(js, 0)}</td></tr>`);
  return `<div class="tabela medidas" role="region" aria-label="${mode}" tabindex="0"><table>
    <caption>${mode} · ${interactive.date} · C32</caption>
    <thead><tr><th scope="col">Framework</th><th scope="col">req/s</th><th scope="col">p99 (ms)</th><th scope="col">RSS (MiB)</th><th scope="col">JS gzip (B)</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table></div>`;
}
const textos = JSON.parse(ler("src", "i18n", "home.json"));
const modeloInicio = ler("src", "index.html");

for (const lang of IDIOMAS) {
  const T = textos[lang];
  const outro = lang === "pt" ? "en" : "pt";
  const local = lang === "pt" ? "pt-BR" : "en-US";
  const valores = {
    ...Object.fromEntries(Object.entries(T).filter(([, v]) => typeof v === "string")),
    lang, lang_outro: outro, raiz: lang === "pt" ? "" : "../",
    url_pt: lang === "pt" ? "./" : "../", url_en: lang === "pt" ? "en/" : "./", url_outro: lang === "pt" ? "en/" : "../",
    transcript: transcript[lang],
    artwork: ler("assets", "oxact-stack.svg"), bytes: interactive.SSR[0][4].toLocaleString(local),
    ssr: results(lang, "SSR"), rsc: results(lang, "RSC"),
    dentro_cartoes: T.dentro_itens.map(([ic, t, d, slug]) => `<a class="recurso" href="docs/${slug}"><span class="ic-caixa">${ICONE(ic)}</span><h3>${t}</h3><p>${d}</p><span class="ler">${T.dentro_ler}${ICONE("seta")}</span></a>`).join(""),
    rod_colunas: T.rod_colunas.map(([t, links]) => `<div><h4>${t}</h4><ul>${links.map(([ic, l, h]) => `<li><a href="${h}">${ICONE(ic)}${l}</a></li>`).join("")}</ul></div>`).join(""),
  };
  let html = preencher(modeloInicio, valores, `home (${lang})`);
  html = html.replace("/*__L__*/", JSON.stringify(T.L));
  const destino = lang === "pt" ? join(aqui, "index.html") : join(aqui, "en", "index.html");
  mkdirSync(join(destino, ".."), { recursive: true });
  writeFileSync(destino, realcarModelos(html));
}
console.log("Oxact · pt + en · " + interactive.date);

// ───────────── Documentação ─────────────
const ROTULOS = {
  pt: { html: "pt-BR", busca: "Buscar na documentação", buscaPh: "Buscar: rotas, ISR, deploy, 422…", nesta: "Nesta página", topo: "Voltar ao topo ↑", ant: "Anterior", prox: "Próxima", pular: "Pular para o conteúdo", fonte: "Fonte desta página", rodape: "Oxact · MIT", menu: "Abrir o menu", paginas: "Páginas da documentação", principal: "Principal", tema: "Alternar tema claro e escuro", navegar: "navegar", abrir: "abrir", entre: "Navegação entre páginas", outro: "English", titulo: "Oxact Docs", privado: "GitHub · acesso restrito", migrar: "Migração" },
  en: { html: "en", busca: "Search the docs", buscaPh: "Search: routes, ISR, deploy, 422…", nesta: "On this page", topo: "Back to top ↑", ant: "Previous", prox: "Next", pular: "Skip to content", fonte: "Source of this page", rodape: "Oxact · MIT", menu: "Open the menu", paginas: "Documentation pages", principal: "Main", tema: "Toggle light and dark theme", navegar: "navigate", abrir: "open", entre: "Page navigation", outro: "Português", titulo: "Oxact Docs", privado: "GitHub · restricted access", migrar: "Migration" },
};
const modeloDoc = ler("src", "docs", "modelo.html");
rmSync(join(aqui, "docs"), { recursive: true, force: true });
rmSync(join(aqui, "en", "docs"), { recursive: true, force: true });

for (const lang of IDIOMAS) {
  const R = ROTULOS[lang];
  definirIdioma(lang);
  const fonte = lang === "pt" ? join(aqui, "src", "docs") : join(aqui, "src", "docs", "en");
  const menuArq = join(fonte, "menu.json");
  if (!existsSync(menuArq)) { console.warn(`docs (${lang}): sem menu.json, pulando`); continue; }
  const menu = JSON.parse(readFileSync(menuArq, "utf8"));
  const saida = lang === "pt" ? join(aqui, "docs") : join(aqui, "en", "docs");
  mkdirSync(saida, { recursive: true });
  const ordem = menu.flatMap((g) => g.paginas.map(([slug, nome]) => ({ slug, nome, grupo: g.grupo })));
  const existentes = ordem.filter((p) => existsSync(join(fonte, `${p.slug}.md`)));
  const faltando = ordem.filter((p) => !existentes.includes(p));
  // Páginas fora do menu com `ponte: slug#ancora` no cabeçalho: o slug antigo
  // continua existindo e leva para o lugar novo (as páginas fundidas).
  const pontes = [], soltas = [];
  for (const f of readdirSync(fonte).filter((f) => f.endsWith(".md") && f !== "FORMATO.md" && !ordem.some((p) => `${p.slug}.md` === f))) {
    const { meta, corpo } = lerCabecalho(readFileSync(join(fonte, f), "utf8"));
    if (meta.ponte) pontes.push({ slug: f.slice(0, -3), meta, corpo });
    else soltas.push(f);
  }
  if (soltas.length) console.warn(`aviso (${lang}): fora do menu.json: ${soltas.join(", ")}`);
  for (const p of pontes) {
    const alvo = p.meta.ponte.split("#")[0];
    if (!ordem.some((o) => o.slug === alvo)) console.warn(`aviso (${lang}): a ponte ${p.slug} aponta para ${alvo}, que não está no menu`);
  }
  if (faltando.length) console.warn(`aviso (${lang}): ainda sem arquivo: ${faltando.map((p) => p.slug).join(", ")}`);

  const href = (slug) => (slug === "index" ? "./" : slug);
  const busca = [];
  const todas = [...existentes, ...pontes.map((p) => ({ slug: p.slug, nome: p.meta.titulo, grupo: "", ponte: p }))];
  for (const [n, pagina] of todas.entries()) {
    const { meta, corpo } = pagina.ponte ?? lerCabecalho(readFileSync(join(fonte, `${pagina.slug}.md`), "utf8"));
    const titulo = meta.titulo ?? pagina.nome;
    const titulos = [];
    let html = renderizar(corpo, titulos);
    if (pagina.slug === "benchmarks") {
      for (const mode of ["SSR", "RSC"]) {
        const marker = `<p>TABLE_${mode}</p>`;
        if (!html.includes(marker)) throw new Error(`benchmarks (${lang}): falta ${marker}`);
        html = html.replace(marker, results(lang, mode));
      }
    }
    const menuHtml = menu.map((g) => {
      const itens = g.paginas.filter(([slug]) => existentes.some((p) => p.slug === slug));
      if (!itens.length) return "";
      return `<div class="menu-grupo"><p>${escapar(g.grupo)}</p><ul>${itens.map(([slug, nome]) => `<li><a href="${href(slug)}"${slug === pagina.slug ? ' aria-current="page"' : ""}>${escapar(nome)}</a></li>`).join("")}</ul></div>`;
    }).join("");
    const sumario = titulos.filter((t) => t.nivel <= 3);
    const sumarioHtml = sumario.length ? `<ul>${sumario.map((t) => `<li class="n${t.nivel}"><a href="#${t.id}">${escapar(t.texto)}</a></li>`).join("")}</ul>` : "";
    const ant = pagina.ponte ? null : existentes[n - 1], prox = pagina.ponte ? null : existentes[n + 1];
    const navegacao = [
      ant ? `<a class="ant" href="${href(ant.slug)}"><span>${R.ant}</span><b>${escapar(ant.nome)}</b></a>` : "<span></span>",
      prox ? `<a class="prox" href="${href(prox.slug)}"><span>${R.prox}</span><b>${escapar(prox.nome)}</b></a>` : "<span></span>",
    ].join("");
    const slugUrl = pagina.slug === "index" ? "" : pagina.slug;
    const valores = {
      lang, html_lang: R.html, raiz: lang === "pt" ? "../" : "../../", inicio: lang === "pt" ? "../" : "../",
      url_outro: lang === "pt" ? `../en/docs/${slugUrl}` : `../../docs/${slugUrl}`, lang_outro: lang === "pt" ? "en" : "pt", lang_curto: (lang === "pt" ? "EN" : "PT"),
      titulo: escapar(titulo), descricao: escapar(meta.descricao ?? ""), grupo: escapar(pagina.grupo),
      menu: menuHtml, sumario: sumarioHtml, navegacao, corpo: "\u0000CORPO\u0000",
      fonte: lang === "pt" ? `site/src/docs/${pagina.slug}.md` : `site/src/docs/en/${pagina.slug}.md`,
      ...Object.fromEntries(Object.entries(R).map(([k, v]) => [`r_${k}`, v])),
    };
    // O corpo entra por último: blocos de código podem conter {{...}} (JSX)
    let pronto = preencher(modeloDoc, valores, `docs/${lang}/${pagina.slug}`).replace("\u0000CORPO\u0000", () => html);
    if (pagina.ponte) {
      const destino = escapar(href(meta.ponte.split("#")[0]) + (meta.ponte.includes("#") ? `#${meta.ponte.split("#")[1]}` : ""));
      pronto = pronto.replace("<head>", `<head>\n<meta http-equiv="refresh" content="0; url=${destino}">\n<link rel="canonical" href="${destino}">\n<meta name="robots" content="noindex">`);
      writeFileSync(join(saida, `${pagina.slug}.html`), pronto);
      continue;
    }
    writeFileSync(join(saida, `${pagina.slug}.html`), pronto);
    const texto = (h) => h.replace(/<pre[\s\S]*?<\/pre>/g, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ").trim();
    busca.push({ p: href(pagina.slug), t: titulo, g: pagina.grupo, d: meta.descricao ?? "" });
    for (const parte of html.split(/(?=<h[23] id=")/)) {
      const m = /^<h([23]) id="([^"]+)">[\s\S]*?<\/a>([\s\S]*?)<\/h\1>/.exec(parte);
      if (!m) continue;
      const corpoSecao = texto(parte.slice(m[0].length));
      busca.push({ p: href(pagina.slug), a: m[2], t: texto(m[3]), g: titulo, d: corpoSecao.slice(0, 200), x: corpoSecao.slice(200, 900) });
    }
  }
  writeFileSync(join(saida, "busca.json"), JSON.stringify(busca));
  console.log(`docs (${lang}): ${existentes.length} páginas, ${pontes.length} pontes, ${busca.length} entradas de busca`);
}
