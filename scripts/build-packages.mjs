// Compila os pacotes TS para JS + .d.ts em dist/ antes de publicar.
// No monorepo os pacotes apontam para src/; publicados, para dist/
// (publishConfig.exports), porque o Node não executa TS dentro de node_modules.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const tsc = join("node_modules", "typescript", "bin", "tsc");
const packages = ["router", "client", "server", "vite", "rsc", "next", "migrate"];

for (const name of packages) {
  const dir = join("packages", name);
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  const config = {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      jsx: "react-jsx",
      strict: true,
      declaration: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      rewriteRelativeImportExtensions: true,
      rootDir: "src",
      outDir: "dist",
      types: ["node"],
    },
    include: ["src"],
  };
  const tsconfig = join(dir, "tsconfig.build.json");
  writeFileSync(tsconfig, `${JSON.stringify(config, null, 2)}\n`);
  try {
    execFileSync(process.execPath, [tsc, "-p", tsconfig], { stdio: "inherit" });
  } finally {
    rmSync(tsconfig);
  }

  // Exports publicados: src/x.ts(x) → dist/x.js (+ tipos).
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const exports = {};
  const published = (source) => {
    const base = source.replace(/^\.\/src\//, "./dist/").replace(/\.tsx?$/, "");
    return { types: `${base}.d.ts`, default: `${base}.js` };
  };
  for (const [key, source] of Object.entries(pkg.exports)) {
    if (typeof source === "string") {
      exports[key] = published(source);
      continue;
    }
    // Condições (ex.: `react-server` para Server Components, ADR-0014).
    exports[key] = Object.fromEntries(Object.entries(source).map(([condition, file]) => [condition, published(file)]));
  }
  pkg.publishConfig = { ...(pkg.publishConfig ?? {}), exports };
  // Mantém o que o pacote já publica além de dist (ex.: shims do @oxact/vite).
  pkg.files = [...new Set(["dist", ...(pkg.files ?? [])])];
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`@oxact/${name}: ok`);
}
