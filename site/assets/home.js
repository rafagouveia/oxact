// Página inicial: tema, entrega e exemplo "Na prática".
// Os textos vêm de window.L (pt ou en), injetado pelo gerador; os números já vêm no HTML.
"use strict";
const L = window.L;
const movimento = !matchMedia("(prefers-reduced-motion: reduce)").matches;
const guardar = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

/* ───── Tema e idioma ───── */
document.querySelectorAll("[data-tema]").forEach((b) => b.addEventListener("click", () => {
  const raiz = document.documentElement;
  const escuro = raiz.dataset.theme ? raiz.dataset.theme === "dark" : !matchMedia("(prefers-color-scheme: light)").matches;
  raiz.dataset.theme = escuro ? "light" : "dark";
  guardar("tema", raiz.dataset.theme);
}));
document.querySelectorAll("[data-idioma]").forEach((a) => a.addEventListener("click", () => guardar("idioma", a.dataset.idioma)));

// Os controles nativos continuam disponíveis sem o script.
const movie = document.querySelector("#player");
const start = document.querySelector(".film-start");
start.hidden = false;
start.addEventListener("click", () => {
  movie.focus({ preventScroll: true });
  movie.play().catch(() => { start.hidden = true; });
});
movie.addEventListener("play", () => { start.hidden = true; }, { once: true });

// A peça destacada representa o JS da tabela, não um download desta página.
const delivery = document.querySelector(".delivery");
delivery.querySelectorAll("button").forEach((button) => {
  button.addEventListener("click", () => {
    delivery.classList.add("chosen");
    delivery.dataset.mode = button.dataset.mode;
    delivery.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
    delivery.querySelectorAll("[data-state]").forEach((s) => { s.hidden = s.dataset.state !== button.dataset.mode; });
  });
});

/* ───── Na prática: editor e app simulado ───── */
{
  const abas = document.querySelectorAll(".editor-abas button"), blocos = document.querySelectorAll(".editor pre[data-arq]");
  blocos.forEach((pre) => { const c = pre.querySelector("code"); c.innerHTML = c.innerHTML.split("\n").map((l) => `<span class="ln">${l || " "}</span>`).join(""); });
  const abrir = (arq) => { abas.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.arq === arq))); blocos.forEach((p) => (p.hidden = p.dataset.arq !== arq)); };
  const marcar = (arq, trecho, classe = "marca") => {
    abrir(arq);
    document.querySelectorAll(".editor .ln.marca, .editor .ln.marca-ok").forEach((l) => l.classList.remove("marca", "marca-ok"));
    [...document.querySelectorAll(`.editor pre[data-arq="${arq}"] .ln`)].find((l) => l.textContent.includes(trecho))?.classList.add(classe);
  };
  abas.forEach((b) => b.addEventListener("click", () => abrir(b.dataset.arq)));
  const form = document.getElementById("app-form"), lista = document.getElementById("app-lista"), erro = document.getElementById("app-erro"), rede = document.getElementById("rede"), cont = document.getElementById("rede-cont");
  let chamadas = 0, inicio = Date.now(), ocupado = false;
  const pausa = (ms) => new Promise((r) => setTimeout(r, movimento ? ms : 0));
  const linha = (q, html) => { const d = document.createElement("div"); d.className = "l"; d.innerHTML = `<span class="q">${q}</span><span>${html}</span>`; rede.append(d); };
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (ocupado) return;
    ocupado = true;
    const titulo = form.titulo.value.trim();
    rede.innerHTML = "";
    linha("→", "POST · criarTarefa()"); await pausa(350);
    linha("Rust", `<span class="r">CSRF</span> <span class="ok">✓</span> · <span class="r">${L.sessaoPolicy}</span> <span class="ok">✓</span>`); await pausa(350);
    if (Date.now() - inicio >= 60000) { chamadas = 0; inicio = Date.now(); }
    if (chamadas >= 10) {
      linha("Rust", `<span class="r">rate limit</span> <span class="x">✗ 10/10</span>`); linha("←", `<span class="x">429</span> ${L.limit}`);
      erro.textContent = L.limit; marcar("actions", "rateLimit"); ocupado = false; return;
    }
    linha("Rust", `<span class="r">rate limit</span> <span class="ok">✓ ${chamadas + 1}/10</span>`); await pausa(350);
    if (titulo.length < 3 || titulo.length > 80) {
      linha("Rust", `<span class="r">schema</span> <span class="x">✗ /titulo: ${titulo.length < 3 ? L.curto : L.longo}</span>`);
      linha("←", `<span class="x">422</span> ${L.invalid} ${L.jsNemRodou}`);
      erro.textContent = L.invalid; marcar("actions", "z.object"); ocupado = false; return;
    }
    chamadas++; cont.textContent = L.chamadas.replace("{n}", chamadas);
    linha("Rust", `<span class="r">schema</span> <span class="ok">✓</span>`); await pausa(350);
    marcar("actions", "insert into", "marca-ok");
    linha("V8", `<span class="v">criarTarefa()</span> → insert · revalidateTag("tarefas")`); await pausa(450);
    linha("←", `<span class="ok">200</span> { ok: true }`); await pausa(300);
    marcar("server", "select id, titulo", "marca-ok");
    linha("→", `GET · /tarefas <span class="ok">200</span>`);
    erro.textContent = "";
    const li = document.createElement("li"); li.className = "nova"; li.textContent = titulo; lista.prepend(li);
    while (lista.children.length > 5) lista.lastChild.remove();
    form.reset(); ocupado = false;
  });
}


/* ───── Por dentro: brilho segue o cursor ───── */
if (movimento) document.querySelectorAll(".recurso").forEach((r) => r.addEventListener("pointermove", (e) => {
  const b = r.getBoundingClientRect(); r.style.setProperty("--mx", `${e.clientX - b.left}px`); r.style.setProperty("--my", `${e.clientY - b.top}px`);
}));
