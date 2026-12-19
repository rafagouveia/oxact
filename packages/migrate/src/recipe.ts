// Contrato local e revisado. O migrador não decide quais ações são públicas,
// não calcula credenciais e não abre o banco do projeto.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Project } from "./project.ts";
import type { Report } from "./report.ts";

const digest = (source: string) => createHash("sha256").update(source).digest("hex");

/** Página privada com um SELECT parametrizado pela identidade e uma lista textual. */
function privatePage(code: string, redirect: string) {
  const view = /^import \{ (\w+) \} from ("[.\/\w-]+");/m.exec(code);
  const select = /const (\w+)\s*=\s*conn\.prepare\("(SELECT (\w+) FROM \w+ WHERE \w+\s*=\s*\? ORDER BY \w+)"\)\.all\(user\)\.map\(x=>String\(x\.(\w+)\)\)/.exec(code);
  if (!view || !select || select[3] !== select[4] || !/const user\s*=\s*await owner\(\)/.test(code)) return;
  const [, component, module] = view;
  const [, list, sql, field] = select;
  if (!code.includes(`return <${component} user={user} ${list}={${list}}/>`)) return;
  return {
    page: `import { ${component} } from ${module};
import type { loader } from "./page.server";

export default function Page({data}:{data:Awaited<ReturnType<typeof loader>>}){
  return <${component} {...data}/>;
}
`,
    server: `import { db } from "@oxact/server/db";
import type { LoaderArgs, RoutePolicy } from "@oxact/client";
export const dynamic = "force-dynamic";
export const policy: RoutePolicy = { type: "authenticated", redirect: ${JSON.stringify(redirect)} };

export async function loader({session}:LoaderArgs){
  if (!session) throw Error("Sessão necessária");
  const rows=await db.query<{${field}:string}>(${JSON.stringify(sql)},[session.user]);
  return {user:session.user,${list}:rows.map(row=>String(row.${field}))};
}
`,
  };
}

export function applyRecipe(project: Project, file: string, report: Report): Set<string> {
  const recipe = JSON.parse(readFileSync(file, "utf8"));
  const { files, page, actions, store, redirect, zod, adapter } = recipe;
  const reviewed = new Set<string>();
  if (![page, actions, store, redirect, zod, adapter].every(value => typeof value === "string") ||
      recipe.version !== 1 || !files || typeof files !== "object" || Array.isArray(files) ||
      !/^app\/(?:[\w-]+\/)*page\.tsx$/.test(page) || !/^app\/(?:[\w-]+\/)*actions\.ts$/.test(actions) ||
      !/^app\/(?:[\w-]+\/)*store\.ts$/.test(store) || !/^\/[\w/-]*$/.test(redirect) || redirect.startsWith("//") ||
      !/^\d+\.\d+\.\d+$/.test(zod) || !/^[a-f0-9]{64}$/.test(adapter)) {
    throw new Error("receita SQLite inválida: confira version, files, page, actions, store, redirect, zod e adapter");
  }
  // Confira também consumidores, layouts e middleware. Arquivos adicionais
  // (inclusive bases locais e .env) nunca são copiados sem revisão.
  const actual = new Set(project.files());
  for (const path of new Set([...Object.keys(files), ...actual])) {
    if (/(^|\/)\.env(?:\.|$)|\.(?:sqlite3?|db)(?:-wal|-shm)?$/i.test(path)) {
      report.blocker(path, "remova bases e configuração privada da pasta de migração");
    } else if (!actual.has(path) || !Object.hasOwn(files, path) || digest(project.read(path)!) !== files[path]) {
      report.blocker(path, "difere da origem revisada: confira dados, permissões e dependências antes de atualizar a receita");
    }
  }
  const server = page.replace(/page\.tsx$/, "page.server.ts");
  for (const path of [server, "MIGRACAO.md", "migracao.json"]) {
    if (actual.has(path)) report.blocker(path, "destino já existente: use a origem Next sem migração anterior");
  }
  for (const path of [page, actions, store]) {
    if (!actual.has(path)) report.blocker(path, "arquivo exigido pela receita ausente");
  }
  if (report.count("blocker")) return reviewed;
  const adapted = readFileSync(join(dirname(file), "actions.ts"), "utf8");
  if (digest(adapted) !== adapter) report.blocker(actions, "adaptador alterado: revise schemas e policies das ações");
  const result = privatePage(project.read(page)!, redirect);
  if (!result) report.blocker(page, "SELECT por usuário não reconhecido: escreva o loader e a policy manualmente");
  const pkg = JSON.parse(project.read("package.json")!);
  const installed = pkg.dependencies?.zod ?? pkg.devDependencies?.zod;
  if (installed && installed !== zod) report.blocker("package.json", "confira a versão do Zod usada pelo adaptador");
  if (!result || report.count("blocker")) return reviewed;

  project.write(page, result.page);
  project.write(server, result.server);
  project.write(actions, adapted);
  project.remove(store);
  pkg.dependencies ??= {};
  pkg.dependencies.zod = zod;
  project.write("package.json", JSON.stringify(pkg));
  report.auto(page, "página síncrona com os dados do loader");
  report.change(server, "policy authenticated e SELECT por session.user. Configure DATABASE_URL e confira o redirect");
  report.change(actions, "adaptador aprovado de ações e sessões. Revise os limites de login e o prazo da sessão");
  report.change(store, "substituído por db e sessão nativa. Sem importar cookies nem alterar tabelas");
  report.auto("package.json", "Zod para os schemas das actions revisadas");
  return new Set([page, server, actions]);
}
