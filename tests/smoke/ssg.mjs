// SSG: `oxact build` pré-renderiza as rotas estáticas (com
// generateStaticParams) e o primeiro acesso já sai do ISR (HIT), em `start`
// e no executável único; `dynamicParams = false` dá 404; `build --static`
// exporta o site e falha, com a lista, se algo exige servidor.
// Cria um app temporário ligado aos pacotes deste clone (`link:`).
// Com `rsc` no fim, o mesmo app no modo RSC (ADR-0014): o build
// pré-renderiza também o Flight de cada página (a navegação no cliente).
// Uso: node tests/smoke/ssg.mjs <oxact> [porta-base] [rsc]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, portBase = "3720", mode] = process.argv.slice(2);
const rsc = mode === "rsc";
if (!binary) {
  console.error("uso: node tests/smoke/ssg.mjs <oxact> [porta-base]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "../..");
const app = mkdtempSync(join(tmpdir(), "rr-ssg-"));
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const link = (name) => `link:${join(repo, "packages", name)}`;

const files = {
  "package.json": JSON.stringify({
    name: "ssg-smoke",
    private: true,
    type: "module",
    dependencies: {
      "@oxact/client": link("client"),
      "@oxact/router": link("router"),
      "@oxact/server": link("server"),
      react: "19.3.1",
      "react-dom": "19.3.1",
    },
    devDependencies: { "@oxact/vite": link("vite"), "@vitejs/plugin-react": "6.3.0", vite: "8.3.8" },
  }),
  "vite.config.ts": [
    'import { oxact } from "@oxact/vite";',
    'import react from "@vitejs/plugin-react";',
    'import { defineConfig } from "vite";',
    "export default defineConfig({ plugins: [react(), oxact()] });",
  ].join("\n"),
  ...(rsc ? { "oxact.config.ts": 'import { defineConfig } from "@oxact/vite";\nexport default defineConfig({ rsc: true });\n' } : {}),
  "app/layout.tsx": [
    "export default function Layout({ children }: { children: React.ReactNode }) {",
    '  return <html lang="pt-BR"><head><meta charSet="utf-8" /></head><body>{children}</body></html>;',
    "}",
  ].join("\n"),
  // Com estado: a página hidrata (o HTML leva o entry do cliente).
  "app/page.tsx": [
    // No modo RSC, uma página com estado é um Client Component.
    ...(rsc ? ['"use client";'] : []),
    'import { Link } from "@oxact/client";',
    'import { useState } from "react";',
    "export default function Home() {",
    "  const [n, setN] = useState(0);",
    '  return <main><h1>Início</h1><button onClick={() => setN(n + 1)}>{n}</button><Link href="/blog/primeiro">post</Link></main>;',
    "}",
  ].join("\n"),
  "app/sobre/page.tsx": "export default function Sobre() { return <h1>Sobre</h1>; }\n",
  "app/sobre/page.server.ts": 'export const dynamic = "force-static";\n',
  "app/blog/[slug]/page.tsx": [
    'import type { PageProps } from "@oxact/client";',
    "export default function Post({ params, data }: PageProps<{ titulo: string; em: string }>) {",
    "  return <article><h1 id=\"titulo\">{data.titulo}</h1><p id=\"slug\">{String(params.slug)}</p><p id=\"em\">{data.em}</p>",
    "    {Array.from({ length: 40 }, (_, i) => <p key={i}>Parágrafo {i} do post, repetido para o HTML passar de 1 KB e ir comprimido.</p>)}</article>;",
    "}",
  ].join("\n"),
  "app/blog/[slug]/page.server.ts": [
    "const posts: Record<string, string> = { primeiro: 'Primeiro post', segundo: 'Segundo post', 'olá': 'Com acento' };",
    "export function generateStaticParams() { return Object.keys(posts).map((slug) => ({ slug })); }",
    "export const dynamicParams = false;",
    "export function loader({ params }: { params: { slug: string } }) {",
    "  return { titulo: posts[params.slug], em: new Date().toISOString() };",
    "}",
  ].join("\n"),
  "app/feed.json/route.ts": [
    'export const dynamic = "force-static";',
    "export function GET() { return Response.json({ posts: 3 }); }",
  ].join("\n"),
  "app/robots.ts": 'export default function robots() { return { rules: [{ userAgent: "*", allow: "/" }] }; }\n',
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(app, file, ".."), { recursive: true });
  writeFileSync(join(app, file), content);
}

const pnpm = process.env.PNPM ?? "pnpm";
const [command, ...prefix] = pnpm.split(" ");
execFileSync(command, [...prefix, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "inherit" });

function start(args, env = {}, exe = binary) {
  const child = spawn(exe, args, { cwd: app, detached: true, stdio: "ignore", env: { ...process.env, ...env } });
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
      const response = await fetch(url);
      await response.arrayBuffer();
      return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/** Tempo até o primeiro byte e o estado do ISR de uma URL. */
async function timed(url) {
  const started = performance.now();
  const response = await fetch(url, { headers: { "accept-encoding": "br" } });
  const ttfb = performance.now() - started;
  const body = await response.text();
  return { status: response.status, cache: response.headers.get("x-oxact-cache"), ttfb, body };
}

const stops = [];
const numbers = [];
try {
  // 1. Build normal: as rotas estáticas vão pré-renderizadas para o dist.
  const started = performance.now();
  execFileSync(binary, ["build", "--app", ".", "--binary", "dist/app"], { cwd: app, stdio: "inherit" });
  numbers.push(`build ${Math.round(performance.now() - started)} ms`);
  const manifest = JSON.parse(readFileSync(join(app, "dist/server/prerender/manifest.json"), "utf8"));
  const urls = manifest.map((page) => page.meta.url).sort();
  const pagesUrls = ["/blog/ol%C3%A1", "/blog/primeiro", "/blog/segundo", "/sobre"];
  const expectedUrls = rsc ? [...pagesUrls.map((u) => `/_oxact/rsc${u}`), ...pagesUrls].sort() : pagesUrls;
  check(JSON.stringify(urls) === JSON.stringify(expectedUrls), `páginas pré-renderizadas: ${urls.join(", ")}`);
  // Já comprimido no build (o .br vale a pena a partir de 1 KB).
  const posts = manifest.filter((page) => page.meta.url.startsWith("/blog/"));
  check(posts.every((page) => existsSync(join(app, "dist/server/prerender", `${page.file}.br`))), "posts sem .br");

  for (const [name, args, exe] of [
    ["start", ["start", "--dist", "dist"], binary],
    ["executável único", [], join(app, "dist/app")],
  ]) {
    const port = String(Number(portBase) + stops.length);
    const base = `http://127.0.0.1:${port}`;
    stops.push(start([...args, "--port", port], { PORT: port }, exe));
    check(await waitUp(`${base}/robots.txt`), `${name}: não subiu`);
    // O primeiro acesso já é HIT: o HTML do build entrou no ISR no boot.
    const post = await timed(`${base}/blog/primeiro`);
    check(post.status === 200 && post.cache === "HIT", `${name}: /blog/primeiro ${post.status} ${post.cache}`);
    check(post.body.includes("Primeiro post"), `${name}: conteúdo do post`);
    const accent = await timed(`${base}/blog/ol%C3%A1`);
    check(accent.cache === "HIT" && accent.body.includes("Com acento"), `${name}: /blog/olá ${accent.cache}`);
    const about = await timed(`${base}/sobre`);
    check(about.cache === "HIT", `${name}: /sobre ${about.cache}`);
    if (rsc) {
      // O Flight do build também: a navegação no cliente já sai do ISR.
      const response = await fetch(`${base}/_oxact/rsc/blog/primeiro`, { headers: { "x-oxact-rsc": "1" } });
      const text = await response.text();
      check(
        response.headers.get("x-oxact-cache") === "HIT" &&
          response.headers.get("content-type")?.startsWith("text/x-component") &&
          text.includes("Primeiro post"),
        `${name}: Flight pré-renderizado ${response.headers.get("x-oxact-cache")} ${response.headers.get("content-type")}`,
      );
    }
    // A data do build fica: a página não é renderizada de novo.
    const again = await timed(`${base}/blog/primeiro`);
    check(/id="em">([^<]+)/.exec(again.body)?.[1] === /id="em">([^<]+)/.exec(post.body)?.[1], `${name}: rerenderizou`);
    // dynamicParams = false: fora da lista é 404.
    const missing = await timed(`${base}/blog/terceiro`);
    check(missing.status === 404, `${name}: /blog/terceiro deveria ser 404: ${missing.status}`);
    // Página dinâmica: renderizada na primeira requisição (MISS/sem cache).
    const home = await timed(`${base}/`);
    numbers.push(`${name}: 1º acesso pré-renderizado ${post.ttfb.toFixed(1)} ms, página dinâmica ${home.ttfb.toFixed(1)} ms`);
    stops.pop()();
  }

  // 2. --static: o site inteiro numa pasta.
  const out = join(app, "site");
  const exported = performance.now();
  execFileSync(binary, ["build", "--app", ".", "--skip-vite", "--static", out], { cwd: app, stdio: "inherit" });
  numbers.push(`--static ${Math.round(performance.now() - exported)} ms (sem o Vite)`);
  for (const file of ["index.html", "sobre.html", "blog/primeiro.html", "blog/olá.html", "404.html", "robots.txt", "feed.json"]) {
    check(existsSync(join(out, file)), `--static: falta ${file}`);
  }
  check(readFileSync(join(out, "blog/segundo.html"), "utf8").includes("Segundo post"), "--static: conteúdo");
  check(readFileSync(join(out, "feed.json"), "utf8").includes('"posts":3'), "--static: route handler estático");
  check(readFileSync(join(out, "404.html"), "utf8").includes("404"), "--static: 404.html");
  const html = readFileSync(join(out, "index.html"), "utf8");
  const entry = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  check(entry && existsSync(join(out, entry)), `--static: entry do cliente ${entry}`);

} catch (error) {
  failures.push(String(error));
} finally {
  for (const stop of stops) stop();
}

/** `build --static` que deve falhar; devolve a saída. */
function refused(args, cwd) {
  const result = spawnSync(binary, ["build", ...args], { cwd, encoding: "utf8" });
  check(result.status !== 0, `--static deveria falhar (${args.join(" ")})`);
  return `${result.stdout}${result.stderr}`;
}

// 3. --static com algo que exige servidor: erro com a lista.
if (!failures.length) {
  mkdirSync(join(app, "app/api"), { recursive: true });
  writeFileSync(join(app, "app/api/route.ts"), "export function POST() { return new Response('x'); }\n");
  const output = refused(["--app", ".", "--static", join(app, "site2")], app);
  check(
    /precisa de servidor/.test(output) && /\/api: route handler dinâmico/.test(output),
    `--static: mensagem do route handler: ${output.slice(-400)}`,
  );
}
// O exemplo (actions e proxy), se já tiver um build.
const hello = join(repo, "examples/hello");
if (!failures.length && existsSync(join(hello, "dist/server/entry.js"))) {
  const output = refused(["--app", hello, "--skip-vite", "--static", join(app, "site3")], repo);
  check(/server actions \(/.test(output) && /proxy\.ts/.test(output), `--static do exemplo: ${output.slice(-600)}`);
}

rmSync(app, { recursive: true, force: true });
if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
for (const line of numbers) console.log(`  ${line}`);
console.log(
  `OK: SSG${rsc ? " no modo RSC (HTML e Flight)" : ""} (generateStaticParams, HIT no 1º acesso em start e no executável, dynamicParams, --static)`,
);
