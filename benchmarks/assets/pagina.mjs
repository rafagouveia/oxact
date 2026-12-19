// Prepara a página de medição da Fase 12 num app (examples/hello):
// duas fotos grandes geradas por script, o CSS do app e um contador.
// Uso: node benchmarks/assets/pagina.mjs <app> antes|depois
//   antes:  <img> comum com o PNG original (como era sem a Fase 12)
//   depois: <Image priority> + <Image> (AVIF/WebP, srcset, lazy)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [app, mode] = process.argv.slice(2);
if (!app || !["antes", "depois"].includes(mode)) {
  console.error("uso: node benchmarks/assets/pagina.mjs <app> antes|depois");
  process.exit(1);
}
const dir = join(app, "app/bench-fotos");
mkdirSync(join(dir, "_img"), { recursive: true });
mkdirSync(join(app, "public/bench"), { recursive: true });
const gen = (out, w, h, seed) => {
  if (!existsSync(out)) execFileSync("node", ["scripts/gen-test-images.mjs", out, String(w), String(h), "foto", String(seed)], { stdio: "inherit" });
};
gen(join(dir, "_img/capa.png"), 2400, 1600, 21);
gen(join(app, "public/bench/galeria.png"), 1600, 1067, 22);

const before = `import capa from "./_img/capa.png";
export const metadata = { title: "Fotos" };
export default function Fotos() {
  return (
    <main>
      <h1>Fotos</h1>
      <img src={String(capa)} alt="capa" width={2400} height={1600} style={{ width: "100%", height: "auto" }} />
      <p>Galeria</p>
      <img src="/bench/galeria.png" alt="galeria" width={1600} height={1067} style={{ width: "50%", height: "auto" }} />
    </main>
  );
}
`;
const after = `import { Image } from "@oxact/client/image";
import capa from "./_img/capa.png";
export const metadata = { title: "Fotos" };
export default function Fotos() {
  return (
    <main>
      <h1>Fotos</h1>
      <Image src={capa} alt="capa" priority placeholder="blur" sizes="(max-width: 48rem) 100vw, 48rem" style={{ width: "100%", height: "auto" }} />
      <p>Galeria</p>
      <Image src="/bench/galeria.png" alt="galeria" width={384} height={256} />
    </main>
  );
}
`;
writeFileSync(join(dir, "page.tsx"), mode === "antes" ? before : after);
console.log(`${dir}/page.tsx: ${mode}`);
