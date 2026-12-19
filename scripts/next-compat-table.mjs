// Tabela de compatibilidade next/* em Markdown, gerada de
// packages/next/src/compat.ts (a mesma tabela que o plugin e o codemod usam).
// Uso: node scripts/next-compat-table.mjs [pt|en]   (imprime)
//      node scripts/next-compat-table.mjs --write    (atualiza o guia e a página "APIs do Next" do site)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NEXT_MODULES } from "../packages/next/src/compat.ts";

const write = process.argv.includes("--write");
function table(lang) {
const LABEL = {
  pt: { ok: "✅ compatível", diff: "⚠️ com diferenças", no: "❌ não suportado", head: "| API do Next | Situação | No oxact |", types: "tipos", def: "padrão", from: "de" },
  en: { ok: "✅ compatible", diff: "⚠️ with differences", no: "❌ not supported", head: "| Next API | Status | In oxact |", types: "types", def: "default", from: "from" },
}[lang];

const escape = (text) => text.replace(/\|/g, "\\|");
const note = (api) => (lang === "en" ? api.noteEn : api.note) ?? "";
const where = (api, module) =>
  api.native ? `\`${api.native.name}\` ${LABEL.from} \`${api.native.module}\`` : module.compat ? `\`${module.compat}\`` : "—";

const rows = [LABEL.head, "|---|---|---|"];
for (const [name, module] of Object.entries(NEXT_MODULES)) {
  const apis = [
    ...(module.default ? [[`\`${name}\` (${LABEL.def})`, module.default]] : []),
    ...(module.anyName ? [[`\`${name}\` (\`Inter\`, \`Roboto_Mono\`…)`, module.anyName]] : []),
    ...Object.entries(module.named).filter(([, api]) => !api.type).map(([api, info]) => [`\`${api}\` (\`${name}\`)`, info]),
  ];
  const types = Object.entries(module.named).filter(([, api]) => api.type);
  if (apis.length === 0 && types.length === 0) {
    const text = lang === "en" ? module.noteEn : module.note;
    rows.push(`| \`${name}\` | ${LABEL[module.status]} | ${escape(text ?? "")} |`);
    continue;
  }
  for (const [label, api] of apis) {
    const target = api.status === "no" ? "" : `${where(api, module)}. `;
    rows.push(`| ${label} | ${LABEL[api.status]} | ${escape(`${target}${note(api)}`.trim())} |`);
  }
  if (types.length > 0) {
    const pages = types.some(([, api]) => api.status === "no");
    const list = types.map(([api, info]) => (info.status === "no" ? `~~\`${api}\`~~` : `\`${api}\``)).join(", ");
    const text = pages ? (lang === "en" ? "Struck-through types belong to the Pages Router." : "Os riscados são do Pages Router.") : "—";
    rows.push(`| ${LABEL.types} ${LABEL.from} \`${name}\`: ${list} | ${LABEL[pages ? "diff" : "ok"]} | ${text} |`);
  }
}
return rows.join("\n");
}

if (!write) {
  console.log(table(process.argv[2] === "en" ? "en" : "pt"));
} else {
  const root = join(import.meta.dirname, "..");
  for (const [file, lang] of [
    ["docs/guia/migrar-do-next.md", "pt"],
    ["site/src/docs/next-api.md", "pt"],
    ["site/src/docs/en/next-api.md", "en"],
  ]) {
    const path = join(root, file);
    const text = readFileSync(path, "utf8");
    const head = lang === "en" ? "| Next API | Status | In oxact |" : "| API do Next | Situação | No oxact |";
    const start = text.indexOf(head);
    // A tabela vai até a próxima seção ou, em next-api.md, até o fim do arquivo
    const next = text.indexOf("\n\n## ", start);
    const end = next >= 0 ? next : text.trimEnd().length;
    if (start < 0) throw new Error(`${file}: tabela não encontrada`);
    writeFileSync(path, text.slice(0, start) + table(lang) + text.slice(end));
    console.log(`${file}: atualizado`);
  }
}
