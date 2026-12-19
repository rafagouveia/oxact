#!/usr/bin/env node
// Encaminha para o binário Rust pré-compilado da plataforma (ADR-0006,
// camada 1: quem usa o framework não precisa de Rust instalado).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

const executable = process.platform === "win32" ? "oxact.exe" : "oxact";
const PLATFORMS = {
  "win32-x64": "@oxact/cli-win32-x64",
  "linux-x64": "@oxact/cli-linux-x64-gnu",
  "linux-arm64": "@oxact/cli-linux-arm64-gnu",
  "darwin-arm64": "@oxact/cli-darwin-arm64",
};

function binary() {
  // Desenvolvimento do próprio framework: aponta para o target/ do cargo.
  if (process.env.OXACT_BINARY) return process.env.OXACT_BINARY;
  // App criado com `create-oxact --local <clone>`: usa o binário que o
  // `cargo build --release` gerou no clone (antes dos pacotes irem ao npm).
  const clone = fileURLToPath(new URL(`../../../target/release/${executable}`, import.meta.url));
  if (existsSync(clone)) return clone;
  const key = `${process.platform}-${process.arch}`;
  const pkg = PLATFORMS[key];
  if (!pkg || !require("../package.json").optionalDependencies?.[pkg]) {
    console.error(`oxact: plataforma ${key} não tem binário pré-compilado nesta versão. Use uma compilação a partir do código-fonte.`);
    process.exit(1);
  }
  try {
    return require.resolve(`${pkg}/bin/${executable}`);
  } catch {
    console.error(`oxact: o pacote ${pkg} não foi instalado (dependências opcionais desativadas?).`);
    process.exit(1);
  }
}

// `oxact migrate <pasta-next>`: o codemod é JS e roda no Node, sem o binário.
if (process.argv[2] === "migrate") {
  let migrate;
  try {
    migrate = await import("@oxact/migrate");
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND" || !String(error.message).includes("@oxact/migrate")) throw error;
    console.error("oxact migrate: o pacote @oxact/migrate não está instalado (use npx @oxact/migrate <pasta>)");
    process.exit(1);
  }
  process.exitCode = await migrate.main(process.argv.slice(3));
} else {
  const path = binary();
  if (!existsSync(path)) {
    console.error(`oxact: binário não encontrado em ${path}`);
    process.exit(1);
  }

  const child = spawn(path, process.argv.slice(2), { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
}
