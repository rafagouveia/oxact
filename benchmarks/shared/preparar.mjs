// Prepara os apps de benchmark: copia as páginas de benchmarks/shared/ para
// cada app e gera a imagem de capa da rota /imagem (PNG de 2400×1600 com
// ruído, 7 MB, gerada por script e fora do git).
// Uso: node benchmarks/shared/preparar.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const b = join(root, "benchmarks");
const pages = readdirSync(join(b, "shared")).filter((f) => f.endsWith("-page.tsx") || f === "estilo.css");
for (const dir of ["oxact-app/app", "oxact-rsc-app/app", "next-app/app", "next-ppr-app/app", "vinext-app/app", "react-router-app/app", "baseline"]) {
  for (const page of pages) copyFileSync(join(b, "shared", page), join(b, dir, page));
}
// A mesma imagem nos apps que têm a rota /imagem.
const hero = join(b, "results/.hero.png");
if (!existsSync(hero)) {
  mkdirSync(join(b, "results"), { recursive: true });
  execFileSync("node", [join(root, "scripts/gen-test-images.mjs"), hero, "2400", "1600", "foto", "21"], { stdio: "ignore" });
}
for (const app of ["oxact-app", "next-app", "vinext-app"]) {
  const dest = join(b, app, "app/_img/hero.png");
  mkdirSync(join(dest, ".."), { recursive: true });
  if (!existsSync(dest)) copyFileSync(hero, dest);
}
