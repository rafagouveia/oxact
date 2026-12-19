// Também usado no navegador pelos widgets da documentação (assets/widgets.js).
// Realce de sintaxe no build (sem dependências). Devolve HTML com <span class="tk-*">.
// Cobre o que a documentação usa: ts/tsx/js, bash, json, dockerfile, ini e text.

export const escapar = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const PALAVRAS_JS = new Set(("import export from default function return const let var async await if else for of in while " +
  "new throw try catch finally type interface extends implements as typeof keyof class null undefined true false " +
  "satisfies void switch case break continue yield this super readonly enum declare").split(" "));
const PALAVRAS_SH = new Set("cd export if then fi for do done in echo sudo exec".split(" "));
const PALAVRAS_DOCKER = new Set("FROM COPY ENV EXPOSE ENTRYPOINT RUN WORKDIR CMD ARG USER LABEL VOLUME HEALTHCHECK AS".split(" "));

function tokens(codigo, regras) {
  const re = new RegExp(regras.map(([, padrao]) => `(${padrao.source})`).join("|"), "gm");
  let saida = "", ultimo = 0;
  for (const m of codigo.matchAll(re)) {
    saida += escapar(codigo.slice(ultimo, m.index));
    const i = m.slice(1).findIndex((g) => g !== undefined);
    const [classe] = regras[i];
    const texto = m[0];
    saida += typeof classe === "function" ? classe(texto) : classe ? `<span class="tk-${classe}">${escapar(texto)}</span>` : escapar(texto);
    ultimo = m.index + texto.length;
  }
  return saida + escapar(codigo.slice(ultimo));
}

function js(codigo, jsx) {
  const regras = [
    ["c", /\/\/[^\n]*|\/\*[\s\S]*?\*\//],
    ["s", /`(?:\\.|\$\{[^}]*\}|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/],
  ];
  if (jsx) {
    // <Tag, </tag e /> (só depois de espaço, parêntese ou início, para não pegar "a < b")
    regras.push([(t) => {
      const m = /^(<\/?)([\w.]+)/.exec(t);
      return `<span class="tk-o">${escapar(m[1])}</span><span class="tk-t">${m[2]}</span>`;
    }, /(?<![\w)\]])<\/?[A-Za-z][\w.]*/]);
    regras.push(["o", /\/?>/]);
    regras.push(["a", /\b[a-zA-Z-]+(?==[{"])/]);
  }
  regras.push(
    ["n", /\b\d[\d_.]*\b/],
    [(t) => (PALAVRAS_JS.has(t) ? `<span class="tk-k">${t}</span>` : t), /\b[A-Za-z_$][\w$]*\b(?!\s*\()/],
    [(t) => (PALAVRAS_JS.has(t) ? `<span class="tk-k">${t}</span>` : `<span class="tk-f">${t}</span>`), /\b[A-Za-z_$][\w$]*(?=\s*\()/],
  );
  return tokens(codigo, regras);
}

function bash(codigo) {
  const temPrompt = /^\$ /m.test(codigo);
  return codigo.split("\n").map((linha) => {
    if (/^\s*#/.test(linha)) return `<span class="tk-c">${escapar(linha)}</span>`;
    const comando = /^\$ (.*)$/.exec(linha);
    if (temPrompt && !comando) return `<span class="tk-saida">${escapar(linha)}</span>`;
    const html = tokens(comando ? comando[1] : linha, [
      ["c", /\s#[^\n]*/],
      ["s", /"(?:\\.|[^"\\])*"|'[^']*'/],
      ["a", /\B--?[\w-]+/],
      ["n", /\b[A-Z_][A-Z0-9_]*(?==)/],
      [(t) => (PALAVRAS_SH.has(t) ? `<span class="tk-k">${t}</span>` : t), /\b[a-z][\w-]*\b/],
    ]);
    return comando ? `<span class="tk-p">$ </span>${html}` : html;
  }).join("\n");
}

const json = (c) => tokens(c, [["a", /"(?:\\.|[^"\\])*"(?=\s*:)/], ["s", /"(?:\\.|[^"\\])*"/], ["n", /-?\b\d[\d.eE+-]*\b/], ["k", /\b(?:true|false|null)\b/]]);
const ini = (c) => tokens(c, [["c", /^\s*[#;][^\n]*/], ["t", /^\[[^\]\n]+\]/], ["a", /^[\w.-]+(?=\s*=)/], ["s", /"[^"\n]*"/]]);
const docker = (c) => tokens(c, [["c", /^\s*#[^\n]*/], ["s", /"(?:\\.|[^"\\])*"/], [(t) => (PALAVRAS_DOCKER.has(t) ? `<span class="tk-k">${t}</span>` : t), /^[A-Z]+\b/], ["n", /\b[A-Z_][A-Z0-9_]*(?==)/]]);
const nginx = (c) => tokens(c, [["c", /#[^\n]*/], ["s", /"[^"\n]*"/], ["k", /^\s*[a-z_]+(?=\s)/], ["n", /\b\d+\b/]]);

export function realcar(codigo, lang = "text") {
  switch (lang) {
    case "ts": case "js": case "mjs": return js(codigo, false);
    case "tsx": case "jsx": return js(codigo, true);
    case "bash": case "sh": case "shell": return bash(codigo);
    case "json": case "jsonc": return json(codigo);
    case "ini": case "env": case "toml": case "systemd": return ini(codigo);
    case "dockerfile": case "docker": return docker(codigo);
    case "nginx": case "caddy": case "caddyfile": return nginx(codigo);
    default: return escapar(codigo);
  }
}
