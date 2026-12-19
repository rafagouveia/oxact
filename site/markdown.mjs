// Markdown da documentação → HTML (sem dependências). O formato aceito está em
// src/docs/FORMATO.md: Markdown comum mais blocos ::: (abas, pm, destaques,
// passos, cartões) e widgets <div data-widget>.
import { escapar, realcar } from "./assets/realce.mjs";

export function lerCabecalho(texto) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(texto);
  if (!m) return { meta: {}, corpo: texto };
  const meta = Object.fromEntries(m[1].split("\n").filter(Boolean).map((l) => {
    const i = l.indexOf(":");
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }));
  return { meta, corpo: texto.slice(m[0].length) };
}

export const slugificar = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/<[^>]+>/g, "").replace(/[`*_]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const SETA = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`;
const ICONES = {
  dica: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/></svg>`,
  nota: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>`,
  aviso: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/></svg>`,
  perigo: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/></svg>`,
};
const TITULOS_IDIOMA = {
  pt: { dica: "Dica", nota: "Nota", aviso: "Atenção", perigo: "Cuidado", copiar: "Copiar", copiarRotulo: "Copiar código" },
  en: { dica: "Tip", nota: "Note", aviso: "Warning", perigo: "Caution", copiar: "Copy", copiarRotulo: "Copy code" },
};
let TITULOS = TITULOS_IDIOMA.pt;
/** Idioma dos rótulos gerados (títulos padrão dos destaques, botão de copiar). */
export function definirIdioma(lang) { TITULOS = TITULOS_IDIOMA[lang] ?? TITULOS_IDIOMA.pt; }

/** Texto em linha: `código`, **negrito**, *itálico*, [links](slug) e <kbd>. */
export function emLinha(texto) {
  const guardados = [];
  const guardar = (html) => `\u0000${guardados.push(html) - 1}\u0000`;
  let s = texto.replace(/`([^`]+)`/g, (_, c) => guardar(`<code>${escapar(c)}</code>`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, url) => guardar(`<a href="${escapar(link(url))}"${/^https?:/.test(url) ? ' rel="noopener"' : ""}>${emLinha(t)}</a>`));
  s = s.replace(/<kbd>([^<]*)<\/kbd>/g, (_, k) => guardar(`<kbd>${escapar(k)}</kbd>`)).replace(/<br\s*\/?>/g, () => guardar("<br>"));
  s = escapar(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => guardados[Number(i)]);
}

/** Links da documentação: `rotas`, `rotas.md#x` → `rotas#x`; externos ficam iguais. */
function link(url) {
  if (/^(https?:|mailto:|#|\.\.\/|\/)/.test(url)) return url;
  return url.replace(/\.md(#|$)/, "$1").replace(/^index(#|$)/, "./$1");
}

/** Converte comandos escritos com npm para os outros gerenciadores. */
export function comandoPara(pm, linha) {
  return linha.split(" && ").map((cmd) => {
    if (pm === "npm") return cmd;
    let m;
    if ((m = /^npm create ([\w@./-]+?)(?:@latest)?( .*)?$/.exec(cmd))) return `${pm} create ${m[1]}${m[2] ?? ""}`;
    if (/^npm (install|i)$/.test(cmd)) return { pnpm: "pnpm install", yarn: "yarn", bun: "bun install" }[pm];
    if ((m = /^npm (?:install|i) (-D |--save-dev )?(.+)$/.exec(cmd))) {
      const dev = m[1] ? (pm === "bun" ? "-d " : "-D ") : "";
      return `${pm} add ${dev}${m[2]}`;
    }
    if ((m = /^npm run ([\w:-]+)(.*)$/.exec(cmd))) return pm === "bun" ? `bun run ${m[1]}${m[2]}` : `${pm} ${m[1]}${m[2]}`;
    if ((m = /^npx (?:-y )?(.+)$/.exec(cmd))) return { pnpm: `pnpm exec ${m[1]}`, yarn: `yarn ${m[1]}`, bun: `bunx ${m[1]}` }[pm];
    return cmd;
  }).join(" && ");
}

let contadorAbas = 0;
function blocoCodigo(lang, arquivo, codigo, extra = "") {
  const rotulo = arquivo ? `<span class="arquivo">${escapar(arquivo)}</span>` : `<span class="lang">${escapar(lang || "texto")}</span>`;
  return `<div class="codigo"${extra}><div class="codigo-topo">${rotulo}<button type="button" class="copiar" aria-label="${TITULOS.copiarRotulo}">${TITULOS.copiar}</button></div><pre><code class="lang-${escapar(lang || "text")}">${realcar(codigo, lang)}</code></pre></div>`;
}
function abas(itens, grupo) {
  const id = `abas-${++contadorAbas}`;
  const botoes = itens.map((it, i) => `<button type="button" role="tab" id="${id}-t${i}" aria-controls="${id}-p${i}" aria-selected="${i === 0}" data-valor="${escapar(it.valor ?? it.rotulo)}">${escapar(it.rotulo)}</button>`).join("");
  const paineis = itens.map((it, i) => `<div class="aba-painel" role="tabpanel" id="${id}-p${i}" aria-labelledby="${id}-t${i}"${i ? " hidden" : ""}><pre><code class="lang-${escapar(it.lang)}">${realcar(it.codigo, it.lang)}</code></pre></div>`).join("");
  return `<div class="codigo abas-codigo"${grupo ? ` data-grupo="${grupo}"` : ""}><div class="codigo-topo"><div class="abas-botoes" role="tablist">${botoes}</div><button type="button" class="copiar" aria-label="${TITULOS.copiarRotulo}">${TITULOS.copiar}</button></div>${paineis}</div>`;
}

/** Renderiza um trecho de Markdown. `titulos` recebe os h2/h3 para o sumário e a busca. */
export function renderizar(md, titulos = [], ids = new Set()) {
  const linhas = md.replace(/\r/g, "").split("\n");
  const html = [];
  let i = 0;
  const idUnico = (base) => { let id = base || "secao", n = 2; while (ids.has(id)) id = `${base}-${n++}`; ids.add(id); return id; };

  const titulo = (nivel, texto) => {
    const m = /^(.*?)\s*\{#([\w-]+)\}$/.exec(texto);
    const t = m ? m[1] : texto;
    const id = idUnico(m ? m[2] : slugificar(t));
    titulos.push({ nivel, texto: t.replace(/[`*]/g, ""), id });
    return `<h${nivel} id="${id}"><a class="ancora" href="#${id}" aria-label="Link para esta seção">#</a>${emLinha(t)}</h${nivel}>`;
  };

  while (i < linhas.length) {
    const linha = linhas[i];

    if (!linha.trim()) { i++; continue; }

    // Blocos :::
    let m = /^:::(\w[\w-]*)\s*(.*)$/.exec(linha);
    if (m) {
      const [, tipo, resto] = m;
      const dentro = [];
      let prof = 1;
      i++;
      while (i < linhas.length) {
        if (/^:::\w/.test(linhas[i])) prof++;
        else if (/^:::\s*$/.test(linhas[i]) && --prof === 0) break;
        dentro.push(linhas[i]);
        i++;
      }
      i++;
      html.push(container(tipo, resto, dentro.join("\n"), titulos, ids, titulo));
      continue;
    }

    // Código
    m = /^```(\w*)\s*(.*)$/.exec(linha);
    if (m) {
      const codigo = [];
      i++;
      while (i < linhas.length && !/^```\s*$/.test(linhas[i])) codigo.push(linhas[i++]);
      i++;
      html.push(blocoCodigo(m[1], m[2].trim(), codigo.join("\n")));
      continue;
    }

    // Títulos
    m = /^(#{2,4})\s+(.*)$/.exec(linha);
    if (m) { html.push(titulo(m[1].length, m[2].trim())); i++; continue; }

    // HTML cru (widgets): até a linha em branco
    if (/^<[a-z!]/i.test(linha.trim())) {
      const bloco = [];
      while (i < linhas.length && linhas[i].trim()) bloco.push(linhas[i++]);
      html.push(bloco.join("\n"));
      continue;
    }

    // Tabela
    if (/^\|/.test(linha) && /^\|?\s*:?-{2,}/.test(linhas[i + 1] ?? "")) {
      const celulas = (l) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
      const cab = celulas(linha);
      const alinh = celulas(linhas[i + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : ""));
      i += 2;
      const corpo = [];
      while (i < linhas.length && /^\|/.test(linhas[i])) corpo.push(celulas(linhas[i++]));
      const td = (tag, c, j) => `<${tag}${alinh[j] ? ` style="text-align:${alinh[j]}"` : ""}>${emLinha(c)}</${tag}>`;
      html.push(`<div class="tabela"><table><thead><tr>${cab.map((c, j) => td("th", c, j)).join("")}</tr></thead><tbody>${corpo.map((l) => `<tr>${l.map((c, j) => td("td", c, j)).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }

    // Citação → nota
    if (/^>\s?/.test(linha)) {
      const bloco = [];
      while (i < linhas.length && /^>\s?/.test(linhas[i])) bloco.push(linhas[i++].replace(/^>\s?/, ""));
      html.push(container("nota", "", bloco.join("\n"), titulos, ids, titulo));
      continue;
    }

    // Listas (com um nível de aninhamento por indentação)
    if (/^\s*([-*]|\d+\.)\s+/.test(linha)) {
      const [lista, prox] = lerLista(linhas, i);
      html.push(lista);
      i = prox;
      continue;
    }

    // Parágrafo
    const par = [];
    while (i < linhas.length && linhas[i].trim() && !/^(```|:::|#{2,4}\s|\||>|\s*([-*]|\d+\.)\s+|<[a-z])/i.test(linhas[i])) par.push(linhas[i++].trim());
    if (!par.length) par.push(linhas[i++].trim());
    html.push(`<p>${emLinha(par.join(" "))}</p>`);
  }
  return html.join("\n");
}

function lerLista(linhas, i) {
  const recuo = (l) => /^\s*/.exec(l)[0].length;
  const base = recuo(linhas[i]);
  const ordenada = /^\s*\d+\./.test(linhas[i]);
  const mesmoTipo = (l) => (ordenada ? /^\s*\d+\.\s+/ : /^\s*[-*]\s+/).test(l);
  const itens = [];
  while (i < linhas.length) {
    const l = linhas[i];
    if (!l.trim()) {
      // lista continua se a próxima linha não vazia for item no mesmo nível
      const prox = linhas.slice(i + 1).find((x) => x.trim());
      if (prox && (recuo(prox) > base || (recuo(prox) === base && mesmoTipo(prox)))) { i++; continue; }
      break;
    }
    const r = recuo(l);
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(l);
    if (r === base && item && mesmoTipo(l)) { itens.push({ texto: [item[1]], sub: [] }); i++; continue; }
    if (r > base && itens.length) {
      if (/^\s*([-*]|\d+\.)\s+/.test(l)) { const [sub, prox] = lerLista(linhas, i); itens.at(-1).sub.push(sub); i = prox; continue; }
      itens.at(-1).texto.push(l.trim()); i++; continue;
    }
    break;
  }
  const tag = ordenada ? "ol" : "ul";
  return [`<${tag}>${itens.map((it) => `<li>${emLinha(it.texto.join(" "))}${it.sub.join("")}</li>`).join("")}</${tag}>`, i];
}

function container(tipo, resto, dentro, titulos, ids, titulo) {
  if (tipo === "abas") {
    const itens = [];
    const re = /^```(\w*)\s*(.*)\n([\s\S]*?)\n```\s*$/gm;
    for (const m of dentro.matchAll(re)) itens.push({ lang: m[1], rotulo: m[2].trim() || m[1], codigo: m[3] });
    return abas(itens);
  }
  if (tipo === "pm") {
    const cmds = dentro.split("\n").map((l) => l.trim()).filter(Boolean);
    return abas(["npm", "pnpm", "yarn", "bun"].map((pm) => ({ rotulo: pm, lang: "bash", codigo: cmds.map((c) => (c.startsWith("#") ? c : `$ ${comandoPara(pm, c)}`)).join("\n") })), "pm");
  }
  if (tipo in TITULOS && tipo !== "copiar" && tipo !== "copiarRotulo") {
    return `<aside class="destaque ${tipo}"><div class="destaque-titulo">${ICONES[tipo]}<span>${emLinha(resto || TITULOS[tipo])}</span></div>${renderizar(dentro, [], ids)}</aside>`;
  }
  if (tipo === "passos") {
    const partes = dentro.split(/^### /m).filter((p) => p.trim());
    return `<ol class="passos">${partes.map((p) => {
      const [t, ...corpo] = p.split("\n");
      return `<li>${titulo(3, t.trim())}${renderizar(corpo.join("\n"), titulos, ids)}</li>`;
    }).join("")}</ol>`;
  }
  if (tipo === "cartoes") {
    const cartoes = dentro.split("\n").map((l) => /^-\s*\[([^\]]+)\]\(([^)]+)\)\s*(.*)$/.exec(l.trim())).filter(Boolean);
    return `<div class="cartoes">${cartoes.map(([, t, url, d]) => `<a class="cartao" href="${escapar(link(url))}"><b>${emLinha(t)}</b><span>${emLinha(d)}</span>${SETA}</a>`).join("")}</div>`;
  }
  return renderizar(dentro, titulos, ids);
}
