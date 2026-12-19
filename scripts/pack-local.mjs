// Empacota os pacotes do framework como o npm publicaria (.tgz), para criar
// apps a partir deste clone antes de os pacotes irem ao npm. O app instala
// os .tgz com o gerenciador que preferir: npm, pnpm, yarn ou bun.
//
// Uso (na raiz do clone):
//   cargo build --release -p oxact-cli
//   corepack pnpm install
//   node scripts/pack-local.mjs          # gera target/pacotes/*.tgz
//
// O `pnpm pack` aplica o publishConfig e troca `workspace:*` pelas versões,
// como na publicação de verdade (.github/workflows/release.yml).
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "target", "pacotes");
const plataformas = { "win32-x64": "cli-win32-x64", "linux-x64": "cli-linux-x64-gnu", "linux-arm64": "cli-linux-arm64-gnu", "darwin-arm64": "cli-darwin-arm64" };
const plataforma = plataformas[`${process.platform}-${process.arch}`];
if (!plataforma) throw new Error(`sem binário para ${process.platform}-${process.arch}`);

const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"] }).toString();

console.log("compilando os pacotes TS…");
run(process.execPath, ["scripts/build-packages.mjs"]);
console.log("copiando o binário da plataforma…");
run(process.execPath, ["scripts/npm-binaries.mjs"]);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const pacotes = ["router", "client", "server", "rsc", "vite", "next", "migrate", "cli", "create-oxact"].map((p) => join(root, "packages", p));
// Todas as plataformas: as outras só com o manifesto (sem binário). O CLI as
// declara como opcionais; cada gerenciador pula as que não são da máquina,
// mas alguns (yarn 1) exigem que existam.
for (const outra of Object.values(plataformas)) pacotes.push(join(root, "npm", outra));
for (const dir of pacotes) {
  const { name } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  // Windows instala o Corepack como .cmd. Só argumentos fixos passam pelo shell.
  if (process.platform === "win32") {
    run("cmd.exe", ["/d", "/c", "corepack", "pnpm", "pack", "--pack-destination", "../../target/pacotes"], dir);
  } else {
    run("corepack", ["pnpm", "pack", "--pack-destination", out], dir);
  }
  console.log(`  ${name}`);
}
console.log(`\n${readdirSync(out).length} pacotes em ${out}`);
