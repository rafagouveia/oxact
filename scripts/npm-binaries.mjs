// Copia o binário de release para o pacote npm da plataforma atual.
// Uso: cargo build --release -p oxact-cli && node scripts/npm-binaries.mjs
// No CI de release roda uma vez por plataforma (matriz) antes do `npm publish`.
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

const targets = {
  "win32-x64": "cli-win32-x64",
  "linux-x64": "cli-linux-x64-gnu",
  "linux-arm64": "cli-linux-arm64-gnu",
  "darwin-arm64": "cli-darwin-arm64",
};
const key = `${process.platform}-${process.arch}`;
const dir = targets[key];
if (!dir) throw new Error(`sem pacote npm para ${key}`);

const executable = process.platform === "win32" ? "oxact.exe" : "oxact";
const source = join("target", "release", executable);
if (!existsSync(source)) throw new Error("rode antes: cargo build --release -p oxact-cli");
const destination = join("npm", dir, "bin", executable);
mkdirSync(join("npm", dir, "bin"), { recursive: true });
copyFileSync(source, destination);
chmodSync(destination, 0o755);
console.log(`${destination}: ${(statSync(destination).size / 1024 / 1024).toFixed(1)} MB`);
