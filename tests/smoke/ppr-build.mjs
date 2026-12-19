// PPR (ADR-0017) no build e aquecimento pelo tráfego, num app temporário
// ligado aos pacotes deste clone:
//
// 1. O shell que lê a requisição fora de <Suspense> (ou um loader que lê
//    headers()) é erro de build claro; no modo RSC, `ppr` também.
// 2. `server.warm`: o binário grava as URLs mais acessadas em warm.json; no
//    restart, as aquece antes de ouvir a porta (o primeiro acesso já é HIT,
//    no ISR e no shell do PPR). Sem o arquivo, o primeiro acesso é MISS.
// 3. `build --warm warm.json`: as URLs cacheáveis entram no executável.
// 4. i18n e draft mode (Fase 15D): um shell por locale, o warm aquece a URL
//    pública de cada um; em preview, nada de PPR, warm nem "use cache".
//
// Uso: node tests/smoke/ppr-build.mjs <oxact> [porta-base]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, portBase = "3740"] = process.argv.slice(2);
if (!binary) {
  console.error("uso: node tests/smoke/ppr-build.mjs <oxact> [porta-base]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "../..");
const app = mkdtempSync(join(tmpdir(), "rr-ppr-"));
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const link = (name) => `link:${join(repo, "packages", name)}`;
const write = (file, content) => {
  mkdirSync(join(app, file, ".."), { recursive: true });
  writeFileSync(join(app, file), content);
};

const config = (extra) =>
  `import { defineConfig } from "@oxact/vite";\nexport default defineConfig(${JSON.stringify(extra)});\n`;
const files = {
  "package.json": JSON.stringify({
    name: "ppr-smoke",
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
  "oxact.config.ts": config({
    i18n: { locales: ["pt", "en"], defaultLocale: "pt" },
    server: { warm: { dir: ".warm", top: 20, interval: 1, budgetMs: 10000 } },
  }),
  // "use cache": um valor aleatório; o mesmo enquanto estiver no cache.
  "app/_dados.ts": [
    'import { cacheLife } from "@oxact/server/cache";',
    'import { getLocale } from "@oxact/server/headers";',
    "export async function sorteio(chave: string) {",
    '  "use cache";',
    '  cacheLife("hours");',
    "  return { chave, v: Math.random().toString(36).slice(2), locale: getLocale() };",
    "}",
  ].join("\n"),
  // PPR por locale: o shell leva o locale e o resultado do "use cache".
  "app/[lang]/vitrine/page.server.ts": [
    'import { draftMode, getLocale } from "@oxact/server/headers";',
    'import { sorteio } from "../../_dados";',
    "export const ppr = true;",
    "export async function loader() {",
    "  return { lang: getLocale(), sorteio: await sorteio(\"vitrine\"), rascunho: (await draftMode()).isEnabled };",
    "}",
  ].join("\n"),
  "app/[lang]/vitrine/page.tsx": [
    'import type { PageProps } from "@oxact/client";',
    "type D = { lang: string; sorteio: { v: string; locale: string }; rascunho: boolean };",
    "export default function Vitrine({ data }: PageProps<D>) {",
    '  return <main><p id="lang">{data.lang}</p><p id="v">{data.sorteio.v}</p><p id="vl">{data.sorteio.locale}</p><p id="modo">{data.rascunho ? "rascunho" : "publicado"}</p></main>;',
    "}",
  ].join("\n"),
  "app/api/preview/route.ts": [
    'import { draftMode } from "@oxact/server/headers";',
    "export async function GET() {",
    "  (await draftMode()).enable();",
    '  return new Response(null, { status: 307, headers: { location: "/" } });',
    "}",
  ].join("\n"),
  "app/layout.tsx": [
    "export default function Layout({ children }: { children: React.ReactNode }) {",
    '  return <html lang="pt-BR"><head><meta charSet="utf-8" /></head><body>{children}</body></html>;',
    "}",
  ].join("\n"),
  "app/page.tsx": "export default function Home() { return <h1>Início</h1>; }\n",
  // ISR sem generateStaticParams: fica frio até o primeiro acesso.
  "app/produto/[id]/page.tsx": [
    'import type { PageProps } from "@oxact/client";',
    "export default function Produto({ data }: PageProps<{ id: string }>) { return <h1 id=\"p\">Produto {data.id}</h1>; }",
  ].join("\n"),
  "app/produto/[id]/page.server.ts": [
    "export const cache = { revalidate: 3600 };",
    "export function loader({ params }: { params: { id: string } }) { return { id: params.id }; }",
  ].join("\n"),
  // PPR: shell + um buraco com a sessão.
  "app/loja/page.tsx": [
    'import { Dynamic, useSession } from "@oxact/client";',
    "function Ola() { const s = useSession(); return <p id=\"ola\">{s ? s.user : \"visitante\"}</p>; }",
    "export default function Loja() {",
    '  return <main><h1>Loja</h1><Dynamic fallback={<p id="ola">…</p>}><Ola /></Dynamic></main>;',
    "}",
  ].join("\n"),
  "app/loja/page.server.ts": "export const ppr = true;\n",
};
for (const [file, content] of Object.entries(files)) write(file, content);

const pnpm = process.env.PNPM ?? "pnpm";
const [command, ...prefix] = pnpm.split(" ");
execFileSync(command, [...prefix, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "inherit" });

function build(...args) {
  return spawnSync(binary, ["build", "--app", ".", ...args], { cwd: app, encoding: "utf8" });
}

function start(exe, port, env = {}) {
  const child = spawn(exe, ["--port", String(port)], {
    cwd: app,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PORT: String(port), ...env },
  });
  return () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill();
    }
  };
}

async function waitUp(url) {
  for (let i = 0; i < 300; i++) {
    try {
      await (await fetch(url)).arrayBuffer();
      return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function state(url, headers = {}) {
  const response = await fetch(url, { headers });
  await response.arrayBuffer();
  return response.headers.get("x-oxact-cache");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stops = [];
const numbers = [];
try {
  // 1. Erros de build claros.
  write("app/quebrada/page.server.ts", "export const ppr = true;\n");
  write(
    "app/quebrada/page.tsx",
    [
      'import { cookies } from "@oxact/server/headers";',
      'export default function Q() { return <p>{cookies().get("x")?.value}</p>; }',
    ].join("\n"),
  );
  let result = build();
  let output = `${result.stdout}${result.stderr}`;
  check(result.status !== 0, "cookies() fora de <Suspense> numa rota com ppr deveria falhar o build");
  check(/\/quebrada: PPR em \/quebrada: o shell não completou/.test(output) && /cookies\(\)/.test(output), `mensagem do shell: ${output.slice(-500)}`);

  write("app/quebrada/page.tsx", "export default function Q() { return <p>ok</p>; }\n");
  write(
    "app/quebrada/page.server.ts",
    [
      'import { headers } from "@oxact/server/headers";',
      "export const ppr = true;",
      'export async function loader() { return { lang: (await headers()).get("accept-language") }; }',
    ].join("\n"),
  );
  result = build("--skip-vite");
  result = build();
  output = `${result.stdout}${result.stderr}`;
  check(result.status !== 0, "headers() no loader de uma rota com ppr deveria falhar o build");
  check(/headers\(\) no loader ou no metadata de uma rota com `ppr`/.test(output), `mensagem do loader: ${output.slice(-500)}`);
  rmSync(join(app, "app/quebrada"), { recursive: true, force: true });

  // "use cache" que lê cookies(): erro de build.
  write(
    "app/dados.ts",
    [
      'import { cookies } from "@oxact/server/headers";',
      'export async function preco() { "use cache"; return (await cookies()).get("moeda"); }',
    ].join("\n"),
  );
  write("app/precos/page.tsx", 'import { preco } from "../dados";\nexport default function P() { void preco; return <p>p</p>; }\n');
  result = build();
  output = `${result.stdout}${result.stderr}`;
  check(result.status !== 0 && /cookies\(\) não pode ser lido aqui/.test(output), `"use cache" com cookies(): ${output.slice(-400)}`);
  rmSync(join(app, "app/dados.ts"));
  rmSync(join(app, "app/precos"), { recursive: true, force: true });

  // RSC: ppr ainda não existe lá; erro claro em vez de servir errado.
  // (Uma página de Server Component, sem hooks: o resto do app vale para os dois modos.)
  write("oxact.config.ts", config({ rsc: true }));
  write("app/loja/page.tsx", "export default function Loja() { return <h1>Loja</h1>; }\n");
  result = build();
  output = `${result.stdout}${result.stderr}`;
  check(result.status !== 0 && /ainda não funciona no modo RSC: \/loja/.test(output), `RSC + ppr: ${output.slice(-600)}`);
  write("oxact.config.ts", files["oxact.config.ts"]);
  write("app/loja/page.tsx", files["app/loja/page.tsx"]);

  // 2. Build bom; o warm grava o tráfego.
  result = build("--binary", "dist/app");
  if (result.status !== 0) throw new Error(`build: ${result.stdout.slice(-1500)}${result.stderr.slice(-1500)}`);
  // /loja e /vitrine em pt e en (um shell por locale).
  check(/shells de PPR\s+3\s+conferidos/.test(result.stdout), `relatório do build: ${result.stdout.slice(-300)}`);
  const exe = join(app, "dist/app");
  let port = Number(portBase);
  const base = () => `http://127.0.0.1:${port}`;
  let stop = start(exe, port);
  stops.push(stop);
  check(await waitUp(`${base()}/`), "não subiu");
  // i18n: um shell por locale, cada um com o seu "use cache".
  const vitrine = async (path, headers = {}) => {
    for (let i = 0; i < 200; i++) {
      const response = await fetch(`${base()}${path}`, { headers });
      const body = await response.text();
      const ppr = response.headers.get("x-oxact-ppr");
      if (ppr === "resume" || ppr === "static" || headers.cookie) {
        const field = (id) => new RegExp(`id="${id}">([^<]*)<`).exec(body)?.[1];
        return { response, ppr, lang: field("lang"), v: field("v"), vl: field("vl"), modo: field("modo") };
      }
      await sleep(25);
    }
    return null;
  };
  const pt = await vitrine("/vitrine");
  const en = await vitrine("/en/vitrine");
  check(pt?.lang === "pt" && pt.vl === "pt" && en?.lang === "en" && en.vl === "en", `shell por locale: ${pt?.lang}/${pt?.vl} ${en?.lang}/${en?.vl}`);
  check(pt?.v && en?.v && pt.v !== en.v, '"use cache" separado por locale');
  check((await vitrine("/vitrine"))?.v === pt?.v, '"use cache" estável no shell');

  // Draft mode: preview liga pelo cookie assinado; em preview, SSR na hora,
  // sem shell, sem "use cache" e sem entrar no warm.json.
  const preview = await fetch(`${base()}/api/preview`, { redirect: "manual" });
  const token = (preview.headers.get("set-cookie") ?? "").split(";")[0];
  check(/^rr_draft=/.test(token), `cookie de preview: ${token}`);
  const draft = await vitrine("/vitrine", { cookie: token });
  check(draft?.ppr === null && draft.modo === "rascunho", `preview com PPR: ${draft?.ppr} ${draft?.modo}`);
  check(draft?.response.headers.get("cache-control") === "private, no-store", `preview: ${draft?.response.headers.get("cache-control")}`);
  check(draft?.v && draft.v !== pt?.v, '"use cache" leu o cache em preview');
  check((await vitrine("/vitrine"))?.v === pt?.v, '"use cache" gravou o valor do preview');
  for (let i = 0; i < 10; i++) await state(`${base()}/produto/so-preview`, { cookie: token });

  // Tráfego enviesado: o 1 é o mais acessado.
  const hot = ["/produto/1", "/produto/2", "/produto/3", "/loja", "/vitrine", "/en/vitrine"];
  for (let round = 0; round < 6; round++) {
    for (const url of hot) await state(`${base()}${url}`);
  }
  await state(`${base()}/produto/frio`);
  await sleep(2500);
  stop();
  stops.pop();
  const file = join(app, ".warm/warm.json");
  check(existsSync(file), "warm.json não foi gravado");
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { urls: [] };
  // O warm.json guarda o caminho interno (com o locale), o mesmo do cache.
  const internal = hot.map((u) => (u === "/vitrine" ? "/pt/vitrine" : u));
  const top = saved.urls.slice(0, internal.length).map((u) => u.url).sort();
  check(JSON.stringify(top) === JSON.stringify([...internal].sort()), `top do warm.json: ${top.join(", ")}`);
  check(!saved.urls.some((u) => u.url.includes("so-preview")), "o warm contou uma requisição em preview");

  // Restart com aquecimento: o primeiro acesso já é HIT (ISR e shell).
  port++;
  const started = performance.now();
  stop = start(exe, port);
  stops.push(stop);
  check(await waitUp(`${base()}/`), "não subiu (com warm)");
  numbers.push(`boot com aquecimento: ${Math.round(performance.now() - started)} ms até responder`);
  for (const url of hot) check((await state(`${base()}${url}`)) === "HIT", `após restart com warm, ${url} não é HIT`);
  check((await state(`${base()}/produto/nunca`)) === "MISS", "URL fora do warm.json deveria ser MISS");
  stop();
  stops.pop();

  // Sem o arquivo: o mesmo binário começa frio.
  port++;
  stop = start(exe, port, { OXACT_WARM_DIR: join(app, ".vazio") });
  stops.push(stop);
  check(await waitUp(`${base()}/`), "não subiu (sem warm)");
  check((await state(`${base()}/produto/1`)) === "MISS", "sem warm.json, /produto/1 deveria ser MISS");
  stop();
  stops.pop();

  // 3. build --warm: as URLs cacheáveis entram no executável.
  writeFileSync(join(app, "oxact.config.ts"), config({}));
  result = build("--skip-vite", "--warm", file, "--binary", "dist/app2");
  check(result.status === 0, `build --warm: ${result.stdout.slice(-400)}${result.stderr.slice(-400)}`);
  port++;
  stop = start(join(app, "dist/app2"), port);
  stops.push(stop);
  check(await waitUp(`${base()}/`), "não subiu (build --warm)");
  for (const url of ["/produto/1", "/produto/2", "/produto/3"]) {
    check((await state(`${base()}${url}`)) === "HIT", `build --warm: ${url} não veio do executável`);
  }
} catch (error) {
  failures.push(String(error?.stack ?? error));
} finally {
  for (const stop of stops) stop();
}

rmSync(app, { recursive: true, force: true });
if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
for (const line of numbers) console.log(`  ${line}`);
console.log("OK: PPR no build (erros claros, RSC) e warm (warm.json, HIT depois do restart, build --warm)");
