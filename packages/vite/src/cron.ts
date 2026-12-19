// Tarefas agendadas (Fase 15): cada arquivo de primeiro nível em `app/cron/`
// é uma tarefa, com o nome do arquivo. O módulo virtual só entra no bundle de
// servidor; o agendador é do Rust.

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";

export const CRON_ID = "virtual:oxact/cron";

const EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** Arquivos de rota que podem morar em `app/cron/` sem virar tarefa. */
const ROUTE_NAMES = new Set(["page", "layout", "route", "loading", "error", "not-found", "page.server"]);

export interface CronFile {
  name: string;
  file: string;
}

export function scanCron(appDir: string): CronFile[] {
  const dir = join(appDir, "cron");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const tasks: CronFile[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const file = join(dir, entry);
    const ext = extname(entry);
    if (!EXTENSIONS.has(ext) || entry.endsWith(".d.ts") || !statSync(file).isFile()) continue;
    const name = basename(entry, ext);
    if (ROUTE_NAMES.has(name) || name.startsWith("_") || /\.(test|spec)$/.test(name)) continue;
    if (!NAME.test(name)) throw new Error(`app/cron/${entry}: nome de tarefa inválido (use letras, números, - e _)`);
    if (tasks.some((t) => t.name === name)) throw new Error(`app/cron/${name}: duas tarefas com o mesmo nome`);
    tasks.push({ name, file });
  }
  return tasks;
}

/** O arquivo cria ou remove uma tarefa? */
export function isCronFile(appDir: string, file: string): boolean {
  const rel = relative(join(appDir, "cron"), file);
  return !rel.startsWith("..") && !rel.includes(sep) && EXTENSIONS.has(extname(rel));
}

/** No servidor, importa cada tarefa; no cliente, nada. */
export function generateCronModule(tasks: CronFile[], root: string, server: boolean): string {
  if (!server || tasks.length === 0) return "export default {};";
  const imports = tasks.map(
    (task, i) => `import * as c${i} from ${JSON.stringify(`/${relative(root, task.file).split(sep).join("/")}`)};`,
  );
  const entries = tasks.map((task, i) => `  ${JSON.stringify(task.name)}: c${i},`);
  return [...imports, "export default {", ...entries, "};"].join("\n");
}
