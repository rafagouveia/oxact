// Comportamentos da documentação: tema, menu, copiar, abas, sumário, busca.
// Os exemplos interativos ficam em widgets.js, carregado só onde há widget.
"use strict";
const guardar = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const EN = document.documentElement.lang.startsWith("en");
const TXT = EN ? { copiar: "Copy", copiado: "Copied", selecione: "Select and copy", nada: "Nothing found for" } : { copiar: "Copiar", copiado: "Copiado", selecione: "Selecione e copie", nada: "Nada encontrado para" };
const ASSETS = new URL(".", document.currentScript.src).href;   // .../assets/
document.querySelectorAll("[data-idioma]").forEach((a) => a.addEventListener("click", () => guardar("idioma", a.dataset.idioma)));
const lerGuardado = (k) => { try { return localStorage.getItem(k); } catch { return null; } };

/* Tema: alterna claro/escuro e lembra a escolha */
document.querySelectorAll("[data-tema]").forEach((b) => b.addEventListener("click", () => {
  const raiz = document.documentElement;
  const escuroAgora = raiz.dataset.theme ? raiz.dataset.theme === "dark" : !matchMedia("(prefers-color-scheme: light)").matches;
  raiz.dataset.theme = escuroAgora ? "light" : "dark";
  guardar("tema", raiz.dataset.theme);
}));

/* Menu lateral no celular */
{
  const lateral = document.getElementById("lateral"), botao = document.querySelector(".menu-botao"), veu = document.querySelector(".veu");
  const abrir = (sim) => { lateral?.classList.toggle("aberta", sim); veu?.classList.toggle("aberto", sim); botao?.setAttribute("aria-expanded", String(sim)); };
  botao?.addEventListener("click", () => {
    abrir(!lateral.classList.contains("aberta"));
    if (lateral.classList.contains("aberta")) (atual || lateral.querySelector("a")).focus();
  });
  veu?.addEventListener("click", () => abrir(false));
  const atual = lateral?.querySelector("[aria-current]");
  if (atual) lateral.scrollTop = Math.max(0, atual.offsetTop - lateral.clientHeight / 2);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && lateral?.classList.contains("aberta")) { abrir(false); botao.focus(); }
  });
  document.addEventListener("focusin", (e) => {
    if (e.target !== botao && !lateral.contains(e.target)) abrir(false);
  });
}

/* Copiar código: em blocos de terminal, só os comandos (sem "$ " e sem a saída) */
document.addEventListener("click", async (e) => {
  const botao = e.target.closest(".codigo .copiar");
  if (!botao) return;
  const bloco = botao.closest(".codigo");
  const code = [...bloco.querySelectorAll("pre code")].find((c) => !c.closest("[hidden]"));
  let texto = code.innerText;
  if (code.classList.contains("lang-bash") && code.querySelector(".tk-p")) {
    texto = texto.split("\n").filter((l) => l.startsWith("$ ")).map((l) => l.slice(2)).join("\n");
  }
  try { await navigator.clipboard.writeText(texto); botao.textContent = TXT.copiado; botao.classList.add("feito"); }
  catch { botao.textContent = TXT.selecione; }
  setTimeout(() => { botao.textContent = TXT.copiar; botao.classList.remove("feito"); }, 1600);
});

if (EN) document.querySelectorAll(".codigo .copiar").forEach((b) => { b.textContent = TXT.copiar; b.setAttribute("aria-label", "Copy code"); });

/* Abas de código; as de gerenciador de pacotes ficam sincronizadas */
function escolherAba(bloco, valor) {
  const botoes = [...bloco.querySelectorAll('[role="tab"]')];
  const alvo = botoes.find((b) => b.dataset.valor === valor);
  if (!alvo) return;
  botoes.forEach((b) => {
    const sim = b === alvo;
    b.setAttribute("aria-selected", String(sim));
    b.tabIndex = sim ? 0 : -1;
    document.getElementById(b.getAttribute("aria-controls")).hidden = !sim;
  });
}
document.addEventListener("click", (e) => {
  const aba = e.target.closest('.abas-codigo [role="tab"]');
  if (!aba) return;
  const bloco = aba.closest(".abas-codigo"), grupo = bloco.dataset.grupo, valor = aba.dataset.valor;
  if (grupo) {
    const antes = aba.getBoundingClientRect().top;
    document.querySelectorAll(`.abas-codigo[data-grupo="${grupo}"]`).forEach((b) => escolherAba(b, valor));
    scrollBy(0, aba.getBoundingClientRect().top - antes); // não pula a página
    guardar(`aba:${grupo}`, valor);
  } else escolherAba(bloco, valor);
});
document.addEventListener("keydown", (e) => {
  const aba = e.target.closest?.('.abas-codigo [role="tab"]');
  if (!aba || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
  const botoes = [...aba.parentElement.children];
  const prox = botoes[(botoes.indexOf(aba) + (e.key === "ArrowRight" ? 1 : -1) + botoes.length) % botoes.length];
  prox.click(); prox.focus();
});
{
  const pm = lerGuardado("aba:pm");
  if (pm) document.querySelectorAll('.abas-codigo[data-grupo="pm"]').forEach((b) => escolherAba(b, pm));
}

/* Sumário: destaca a seção visível */
{
  const links = [...document.querySelectorAll(".sumario a[href^='#']")].filter((a) => a.getAttribute("href").length > 1);
  const alvos = links.map((a) => document.getElementById(decodeURIComponent(a.getAttribute("href").slice(1)))).filter(Boolean);
  if (alvos.length) {
    const marcar = () => {
      let atual = alvos[0];
      for (const h of alvos) if (h.getBoundingClientRect().top < 120) atual = h;
      links.forEach((a) => a.classList.toggle("ativo", a.getAttribute("href") === `#${atual.id}`));
    };
    addEventListener("scroll", marcar, { passive: true });
    marcar();
  }
}

/* Busca (Ctrl+K ou /) */
{
  const dialogo = document.getElementById("busca"), campo = dialogo?.querySelector("input"), lista = document.getElementById("busca-resultados");
  let indice = null, selecionado = 0, resultados = [];
  const normal = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const marcar = (texto, termos) => {
    let html = esc(texto);
    for (const t of termos) if (t.length > 1) html = html.replace(new RegExp(`(${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi"), "<mark>$1</mark>");
    return html;
  };
  async function carregar() {
    if (indice) return indice;
    try { indice = await (await fetch("busca.json")).json(); } catch { indice = []; }
    indice.forEach((r) => { r.n = normal(`${r.t} ${r.g} ${r.d} ${r.x ?? ""}`); r.nt = normal(r.t); });
    return indice;
  }
  function desenhar() {
    if (!indice) return;
    const q = normal(campo.value.trim());
    const termos = q.split(/\s+/).filter(Boolean);
    if (!termos.length) {
      resultados = indice.filter((r) => !r.a).slice(0, 12);
    } else {
      resultados = indice.map((r) => {
        if (!termos.every((t) => r.n.includes(t))) return null;
        let p = 0;
        for (const t of termos) { if (r.nt.startsWith(t)) p += 6; else if (r.nt.includes(t)) p += 4; else p += 1; }
        if (!r.a) p += 2;
        return [p, r];
      }).filter(Boolean).sort((a, b) => b[0] - a[0]).slice(0, 30).map(([, r]) => r);
    }
    selecionado = 0;
    lista.innerHTML = resultados.length
      ? resultados.map((r, i) => `<li><a href="${r.p}${r.a ? `#${r.a}` : ""}" role="option" aria-selected="${i === 0}"><small>${esc(r.a ? r.g : r.g)}</small><b>${marcar(r.t, termos)}</b>${r.d ? `<span>${marcar(r.d, termos)}</span>` : ""}</a></li>`).join("")
      : `<li class="busca-vazio">${TXT.nada} “${esc(campo.value)}”.</li>`;
  }
  function mover(d) {
    const itens = lista.querySelectorAll("a");
    if (!itens.length) return;
    selecionado = (selecionado + d + itens.length) % itens.length;
    itens.forEach((a, i) => a.setAttribute("aria-selected", String(i === selecionado)));
    itens[selecionado].scrollIntoView({ block: "nearest" });
  }
  async function abrir() {
    if (!dialogo || dialogo.open) return;
    dialogo.showModal();
    campo.value = "";
    await carregar();
    if (!dialogo.open) return;
    desenhar();
    campo.focus();
  }
  document.getElementById("abrir-busca")?.addEventListener("click", abrir);
  addEventListener("keydown", (e) => {
    if ((e.key === "k" && (e.ctrlKey || e.metaKey)) || (e.key === "/" && !/input|textarea|select/i.test(document.activeElement?.tagName ?? ""))) { e.preventDefault(); abrir(); }
  });
  campo?.addEventListener("input", desenhar);
  campo?.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); dialogo.close(); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); mover(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); mover(-1); }
    else if (e.key === "Enter") { const a = lista.querySelectorAll("a")[selecionado]; if (a) { e.preventDefault(); location.href = a.href; dialogo.close(); } }
  });
  dialogo?.addEventListener("click", (e) => { if (e.target === dialogo) dialogo.close(); if (e.target.closest("a")) dialogo.close(); });
}

/* Widgets: carrega o script e o CSS só se a página tiver algum */
if (document.querySelector("[data-widget]")) {
  const css = document.createElement("link");
  css.rel = "stylesheet"; css.href = `${ASSETS}widgets.css`;
  document.head.append(css);
  const js = document.createElement("script");
  js.type = "module"; js.src = `${ASSETS}widgets.js`;
  document.body.append(js);
}
