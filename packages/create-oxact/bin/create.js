#!/usr/bin/env node
// Cria um app oxact com o gerenciador de pacotes que você preferir:
//   npm create oxact@beta meu-app
//   pnpm create oxact meu-app
//   yarn create oxact meu-app
//   bun create oxact meu-app
//
// Antes dos pacotes irem ao npm, a partir de um clone do framework:
//   node <clone>/packages/create-oxact/bin/create.js meu-app --local <clone>
//     usa os .tgz de `node scripts/pack-local.mjs` (qualquer gerenciador)
//   ... --link <clone>
//     liga as pastas do clone (só pnpm; edições no framework valem na hora)
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args.splice(i, 2)[1];
};
const local = flag("--local");
const link = flag("--link");
const pmFlag = flag("--pm");
const name = args[0] ?? "meu-app";
const target = resolve(name);

/** Gerenciador que chamou o create (npm_config_user_agent), ou --pm. */
function packageManager() {
  if (pmFlag) return pmFlag;
  const agent = process.env.npm_config_user_agent ?? "";
  for (const pm of ["pnpm", "yarn", "bun"]) if (agent.startsWith(`${pm}/`)) return pm;
  return "npm";
}
const COMMANDS = {
  npm: { install: "npm install", run: (s) => `npm run ${s}` },
  pnpm: { install: "pnpm install", run: (s) => `pnpm ${s}` },
  yarn: { install: "yarn", run: (s) => `yarn ${s}` },
  bun: { install: "bun install", run: (s) => `bun run ${s}` },
};
const pm = COMMANDS[packageManager()] ? packageManager() : "npm";

/** `.tgz` de `scripts/pack-local.mjs` no clone, por nome de pacote. */
function localTarballs(clone) {
  const dir = resolve(clone, "target", "pacotes");
  if (!existsSync(dir)) {
    console.error(`Não achei ${dir}.\nNo clone, rode antes: node scripts/pack-local.mjs`);
    process.exit(1);
  }
  const tarballs = {};
  for (const file of readdirSync(dir)) {
    const match = /^oxact-(.+)-\d+\.\d+\.\d+.*\.tgz$/.exec(file);
    if (match) tarballs[`@oxact/${match[1]}`] = `file:${join(dir, file).replaceAll("\\", "/")}`;
  }
  return tarballs;
}

if (existsSync(target) && readdirSync(target).length > 0) {
  console.error(`A pasta ${name} já existe e não está vazia.`);
  process.exit(1);
}

cpSync(join(here, "../template"), target, { recursive: true });
renameSync(join(target, "_gitignore"), join(target, ".gitignore"));

const pkgPath = join(target, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const binary = process.platform === "win32" ? "dist/app.exe" : "dist/app";
pkg.scripts["build:binary"] = `oxact build --binary ${binary}`;
pkg.name = basename(target).toLowerCase().replace(/[^a-z0-9-]/g, "-");
const tarballs = local ? localTarballs(local) : null;
for (const field of ["dependencies", "devDependencies"]) {
  for (const dep of Object.keys(pkg[field])) {
    if (!dep.startsWith("@oxact/")) continue;
    if (tarballs) pkg[field][dep] = tarballs[dep];
    else if (link) pkg[field][dep] = `link:${resolve(link, "packages", dep.slice("@oxact/".length))}`;
    else pkg[field][dep] = version.includes("-") ? version : `^${version}`;
  }
}
if (link && !tarballs) {
  // O TypeScript também verifica os fontes do workspace ligados ao app.
  const tsconfigPath = join(target, "tsconfig.json");
  const tsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8"));
  tsconfig.compilerOptions.allowImportingTsExtensions = true;
  writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`);

  // Mesma instância de tipos do Vite: no pnpm, os peers instalados
  // também entram na identidade do pacote.
  const fromClone = createRequire(resolve(link, "package.json"));
  const readManifest = (require, name) => {
    try {
      return require(`${name}/package.json`);
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND" && error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    }
  };
  const vite = readManifest(fromClone, "vite");
  if (vite) {
    pkg.devDependencies.vite = vite.version;
    const fromVite = createRequire(fromClone.resolve("vite/package.json"));
    for (const peer of Object.keys(vite.peerDependencies ?? {})) {
      const installed = readManifest(fromVite, peer);
      if (installed) pkg.devDependencies[peer] = installed.version;
    }
  }
}
if (tarballs) {
  // Os pacotes dependem uns dos outros pela versão (ex.: client → router), que
  // ainda não está no npm: cada gerenciador é apontado para o .tgz local.
  pkg.overrides = { ...tarballs }; // npm e bun
  pkg.resolutions = { ...tarballs }; // yarn e bun
  // pnpm: as configurações ficam no pnpm-workspace.yaml.
  const linhas = Object.entries(tarballs).map(([nome, origem]) => `  "${nome}": "${origem}"`);
  writeFileSync(join(target, "pnpm-workspace.yaml"), `overrides:\n${linhas.join("\n")}\n`);
}
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
if (pm === "yarn") {
  // Yarn 2+: node_modules em vez de PnP (o CLI roda o Vite de node_modules).
  writeFileSync(join(target, ".yarnrc.yml"), "nodeLinker: node-modules\n");
}

const { run } = COMMANDS[pm];
// Yarn 1 com os .tgz locais não pula os binários de outras plataformas.
const install = pm === "yarn" && tarballs ? "yarn install --ignore-platform" : COMMANDS[pm].install;
console.log(`
App criado em ${name}.

  cd ${name}
  ${install}
  ${run("dev")}${" ".repeat(Math.max(1, 21 - run("dev").length))}# http://127.0.0.1:3000 com HMR

Produção:
  ${run("build:binary")}${" ".repeat(Math.max(1, 21 - run("build:binary").length))}# um executável com tudo embutido: ${binary}

Funciona com npm, pnpm, yarn ou bun; o Vite roda com o Node 24+ ou com o Bun.
Agentes: AGENTS.md tem as convenções, e o dev server expõe um MCP em
http://localhost:3000/_oxact/mcp (o .mcp.json já o registra no Claude Code).
`);
