// Tailwind CSS v4 com @tailwindcss/vite, no dev e no build: o CSS compilado
// chega à página num <link> só (sem o tailwindcss/index.css repetido).
// Cria um app temporário ligado aos pacotes deste clone (`link:`).
// Uso: node tests/smoke/tailwind.mjs <oxact> [porta-base]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, portBase = "3410"] = process.argv.slice(2);
if (!binary) {
  console.error("uso: node tests/smoke/tailwind.mjs <oxact> [porta-base]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "../..");
const app = mkdtempSync(join(tmpdir(), "rr-tailwind-"));
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const link = (name) => `link:${join(repo, "packages", name)}`;

const files = {
  "package.json": JSON.stringify(
    {
      name: "tailwind-smoke",
      private: true,
      type: "module",
      dependencies: {
        "@oxact/client": link("client"),
        "@oxact/router": link("router"),
        "@oxact/server": link("server"),
        react: "19.3.1",
        "react-dom": "19.3.1",
      },
      devDependencies: {
        "@oxact/vite": link("vite"),
        "@tailwindcss/vite": "4.3.5",
        "@vitejs/plugin-react": "6.3.0",
        tailwindcss: "4.3.5",
        vite: "8.3.8",
      },
    },
    null,
    2,
  ),
  "vite.config.ts": [
    'import tailwindcss from "@tailwindcss/vite";',
    'import { oxact } from "@oxact/vite";',
    'import react from "@vitejs/plugin-react";',
    'import { defineConfig } from "vite";',
    "export default defineConfig({ plugins: [tailwindcss(), react(), oxact()] });",
  ].join("\n"),
  "app/globals.css": '@import "tailwindcss";\n',
  "app/layout.tsx": [
    'import "./globals.css";',
    "export default function Layout({ children }: { children: React.ReactNode }) {",
    '  return <html lang="en"><head><meta charSet="utf-8" /></head><body>{children}</body></html>;',
    "}",
  ].join("\n"),
  "app/page.tsx": 'export default function Page() { return <h1 className="bg-red-500 text-center">Tailwind</h1>; }\n',
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(app, file, ".."), { recursive: true });
  writeFileSync(join(app, file), content);
}

const pnpm = process.env.PNPM ?? "pnpm";
const [command, ...prefix] = pnpm.split(" ");
execFileSync(command, [...prefix, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "inherit" });

/** Sobe um processo num grupo próprio, para derrubar tudo no fim. */
function start(args, env = {}) {
  const child = spawn(binary, args, { cwd: app, detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  return () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill();
    }
  };
}

async function waitUp(url) {
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * As folhas da página e o CSS de cada uma: `<link rel="stylesheet">` ou, em
 * produção, o CSS inline (`<style data-href>`, abaixo do teto da Fase 12).
 */
async function stylesheets(base) {
  const html = await (await fetch(`${base}/`)).text();
  const linked = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
  const inline = [...html.matchAll(/<style[^>]* data-href="([^"]+)"[^>]*>([\s\S]*?)<\/style>/g)];
  const hrefs = [...linked, ...inline.flatMap((m) => m[1].split(" "))];
  const css = [
    ...(await Promise.all(linked.map(async (href) => (await fetch(new URL(href, base))).text()))),
    ...inline.map((m) => m[2]),
  ];
  return { html, hrefs, css };
}

const stops = [];
try {
  // Dev: o CSS vem do Vite, já com o `@import "tailwindcss"` resolvido.
  const devBase = `http://127.0.0.1:${portBase}`;
  stops.push(start(["dev", "--app", ".", "--port", portBase]));
  check(await waitUp(devBase), "o dev não subiu");
  const dev = await stylesheets(devBase);
  check(dev.hrefs.length === 1, `dev: ${dev.hrefs.length} folhas de estilo (esperava 1): ${dev.hrefs.join(", ")}`);
  check(dev.css.some((css) => css.includes(".bg-red-500")), "dev: a classe bg-red-500 não está no CSS");
  check(dev.html.includes("Tailwind"), "dev: página não renderizou");
  stops.pop()();

  // Build e produção.
  execFileSync(binary, ["build", "--app", "."], { cwd: app, stdio: "inherit" });
  const prodPort = String(Number(portBase) + 1);
  const prodBase = `http://127.0.0.1:${prodPort}`;
  stops.push(start(["start", "--dist", "dist", "--port", prodPort]));
  check(await waitUp(prodBase), "a produção não subiu");
  const prod = await stylesheets(prodBase);
  check(prod.hrefs.length === 1, `produção: ${prod.hrefs.length} folhas de estilo: ${prod.hrefs.join(", ")}`);
  check(prod.css.some((css) => css.includes(".bg-red-500")), "produção: a classe bg-red-500 não está no CSS");
} finally {
  for (const stop of stops) stop();
  rmSync(app, { recursive: true, force: true });
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: Tailwind v4 no dev e no build, CSS numa folha só (link ou inline)");
