// CLI do codemod. Sem `--write`, só mostra o relatório e o diff (dry-run).
//
//   npx oxact migrate ./meu-app-next            # relatório + diff
//   npx oxact migrate ./meu-app-next --write    # aplica na própria pasta
//   npx oxact migrate ./meu-app-next --out ../meu-app-oxact

import { existsSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { unifiedDiff } from "./diff.ts";
import { migrate } from "./index.ts";
import { copyProject } from "./project.ts";

const HELP = `oxact migrate <pasta-next> [opções]

Analisa um app Next.js (App Router) e migra para o oxact.
Por padrão roda em modo --dry-run: mostra o relatório e o diff, sem gravar.

Opções:
  --write          grava as mudanças na própria pasta
  --out <pasta>    copia o app para <pasta> e grava lá (o original fica intacto)
  --recipe <json>  aplica adaptações revisadas de servidor em cópia SSR (--out)
  --rsc            modo React Server Components: páginas async ficam como estão
  --no-diff        não mostra o diff
  --json           relatório em JSON (para CI)
  --link <clone>   dependências link: para um clone do oxact (antes do npm)
  --version <v>    versão dos pacotes @oxact/* (padrão: 0.0.0)
`;

interface Args {
  dir?: string;
  write: boolean;
  out?: string;
  recipe?: string;
  rsc: boolean;
  diff: boolean;
  json: boolean;
  link?: string;
  version?: string;
}

function parseArgs(argv: string[]): Args | string {
  const args: Args = { write: false, rsc: false, diff: true, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} precisa de um valor`);
      return next;
    };
    if (arg === "--help" || arg === "-h") return HELP;
    else if (arg === "--write") args.write = true;
    else if (arg === "--dry-run") args.write = false;
    else if (arg === "--out") args.out = value();
    else if (arg === "--recipe") args.recipe = resolve(value());
    else if (arg === "--rsc") args.rsc = true;
    else if (arg === "--no-diff") args.diff = false;
    else if (arg === "--json") args.json = true;
    else if (arg === "--link") args.link = resolve(value());
    else if (arg === "--version") args.version = value();
    else if (arg.startsWith("-")) throw new Error(`opção desconhecida: ${arg}\n\n${HELP}`);
    else if (!args.dir) args.dir = arg;
    else throw new Error(`argumento a mais: ${arg}`);
  }
  return args;
}

export async function main(argv: string[]): Promise<number> {
  let args: Args | string;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  if (typeof args === "string") {
    console.log(args);
    return 0;
  }
  const source = resolve(args.dir ?? ".");
  if (!existsSync(join(source, "package.json"))) {
    console.error(`${source}: sem package.json. Uso: oxact migrate <pasta-next>`);
    return 2;
  }
  if (args.recipe && (args.write || args.rsc)) {
    console.error("--recipe requer SSR e destino novo com --out, sem --write");
    return 2;
  }
  if (argv.includes("--dry-run")) {
    args.write = false;
    args.out = undefined;
  }
  let dir = source;
  if (args.out) {
    dir = resolve(args.out);
    if (dir.startsWith(source + sep)) {
      console.error("--out precisa ficar fora do projeto de origem");
      return 2;
    }
    if (existsSync(dir)) {
      console.error(`${dir} já existe: escolha uma pasta nova para --out`);
      return 2;
    }
    if (!args.recipe) copyProject(source, dir);
  }

  let result;
  try {
    result = await migrate({ dir: args.recipe ? source : dir, recipe: args.recipe, rsc: args.rsc, link: args.link, version: args.version, modulesDir: source });
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const { report, changes, seconds } = result;
  const blocked = args.recipe && report.count("blocker") > 0;
  const write = !blocked && (args.write || Boolean(args.out));
  if (args.json) {
    console.log(JSON.stringify({ seconds, write, summary: report.summary(), manualEdits: report.manualEdits, entries: report.entries, files: changes.map((change) => change.path) }, null, 2));
  } else {
    if (args.diff && !write) for (const change of changes) process.stdout.write(unifiedDiff(change));
    console.log(report.text());
    console.log(`${changes.length} arquivo(s) ${write ? "alterado(s)" : "a alterar"} em ${seconds.toFixed(2)} s.`);
  }
  if (blocked) return 1;
  if (write) {
    if (args.recipe) copyProject(source, dir);
    result.project.write("MIGRACAO.md", report.markdown({ from: args.dir ?? ".", seconds }));
    result.project.apply(dir);
    if (!args.json) {
      console.log(`\nGravado em ${dir}. Relatório: ${join(dir, "MIGRACAO.md")}.`);
      console.log("Próximos passos: instale as dependências (npm install) e rode `oxact build`.");
    }
  } else if (!args.json) {
    console.log("\nModo --dry-run: nada foi gravado. Rode com --write (ou --out <pasta>) para aplicar.");
  }
  if (args.json && write) writeFileSync(join(dir, "migracao.json"), `${JSON.stringify(report.entries, null, 2)}\n`);
  return report.count("blocker") > 0 ? 1 : 0;
}
