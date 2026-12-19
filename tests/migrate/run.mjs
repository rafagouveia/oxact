// Migração real: roda o codemod (`oxact migrate`) em dois apps Next.js,
// instala, faz o `oxact build`, sobe o servidor e confere as páginas por
// HTTP e no navegador. Mede o tempo de cada etapa e conta as edições manuais
// que o relatório deixou.
//
// Apps:
// - tests/migrate/next-blog, migrado duas vezes: no modo SSR (páginas async
//   viram loader) e com --rsc (ficam Server Components); depois, o layout e a
//   busca voltam a importar next/* direto, para testar só o nextCompat().
//   App Router, layout, Link, useRouter, next/image,
//   next/font (Google e local), route handler, middleware, metadata,
//   generateStaticParams, next/dynamic, next/script, unstable_cache e next.config;
// - benchmarks/next-app: o app do benchmark (com as páginas de benchmarks/shared).
//
// Uso: node tests/migrate/run.mjs <oxact> <chrome> [porta-base]
// (`PNPM="corepack pnpm"` se o pnpm não estiver no PATH.)
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch, sleep, waitFor } from "../smoke/cdp.mjs";

const [binary, chrome, portBase = "3930"] = process.argv.slice(2);
if (!binary || !chrome) {
  console.error("uso: node tests/migrate/run.mjs <oxact> <chrome> [porta-base]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "../..");
const work = mkdtempSync(join(tmpdir(), "rr-migrate-"));
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
  return ok;
};
const pnpm = (process.env.PNPM ?? "pnpm").split(" ");
const results = [];
const stops = [];

function timed(fn) {
  const start = performance.now();
  const value = fn();
  return { value, seconds: (performance.now() - start) / 1000 };
}

function copyApp(from, to) {
  cpSync(from, to, {
    recursive: true,
    filter: (source) => !/[\\/](node_modules|\.next|dist|\.oxact)$/.test(source),
  });
}

function startServer(dir, port) {
  const child = spawn(binary, ["start", "--dist", "dist", "--port", String(port), "--insecure-cookies"], {
    cwd: dir,
    detached: true,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, OXACT_SECRET: "x".repeat(48), OXACT_CSP: "strict" },
  });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill();
    }
  };
  stops.push(stop);
  return stop;
}

async function waitUp(url) {
  for (let i = 0; i < 200; i++) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return true;
    } catch {}
    await sleep(100);
  }
  return false;
}

/** Codemod + install + build. */
function migrateApp(name, source, prepare, extra = []) {
  const original = join(work, `${name}-next`);
  const migrated = join(work, name);
  copyApp(source, original);
  prepare?.(original);
  const codemod = timed(() =>
    execFileSync(process.execPath, [join(repo, "packages/migrate/bin/oxact-migrate.js"), original, "--out", migrated, "--link", repo, "--json", ...extra], {
      encoding: "utf8",
    }),
  );
  const report = JSON.parse(codemod.value);
  const install = timed(() => execFileSync(pnpm[0], [...pnpm.slice(1), "install", "--prefer-offline", "--ignore-workspace"], { cwd: migrated, stdio: "ignore" }));
  const build = timed(() => execFileSync(binary, ["build", "--app", "."], { cwd: migrated, stdio: ["ignore", "ignore", "inherit"] }));
  const blockers = report.entries.filter((entry) => entry.kind === "blocker");
  check(blockers.length === 0, `${name}: bloqueios no relatório: ${blockers.map((entry) => entry.message).join("; ")}`);
  const result = {
    app: name,
    files: report.files.length,
    codemod: Number(report.seconds.toFixed(3)),
    codemodProcess: Number(codemod.seconds.toFixed(2)),
    install: Number(install.seconds.toFixed(2)),
    build: Number(build.seconds.toFixed(2)),
    manualEdits: report.manualEdits,
    manual: report.entries.filter((entry) => entry.kind === "manual" || entry.kind === "blocker").map((entry) => `${entry.file}: ${entry.message}`),
    summary: report.summary,
  };
  results.push(result);
  return migrated;
}

/** O React hidratou: os elementos ganham as props dele. */
const HYDRATED = `(() => { const a = document.querySelector("nav a, main"); return !!a && Object.keys(a).some((key) => key.startsWith("__reactProps")); })()`;

async function text(url, init) {
  const response = await fetch(url, { redirect: "manual", ...init });
  return { response, body: await response.text() };
}

/** Páginas, proxy, config, route handler e navegador do next-blog migrado. */
async function checkBlog(blog, port, label) {
  const c = (ok, message) => check(ok, `${label}: ${message}`);
  const base = `http://127.0.0.1:${port}`;
  startServer(blog, port);
  c(await waitUp(`${base}/`), "next-blog: o servidor não subiu");

  let { response, body } = await text(`${base}/`);
  c(response.status === 200, `/: status ${response.status}`);
  c(body.includes("Últimos posts") && body.includes("Olá, mundo"), "/: posts não renderizaram (loader)");
  c(body.includes("/_oxact/image?url="), "/: <Image> sem o otimizador");
  // No modo RSC as fontes vêm só pelo CSS da rota (sem <link rel="preload">).
  c(label === "rsc" ? /__className_/.test(body) : /<link[^>]+rel="preload"[^>]+as="font"|rrfont-/.test(body), "/: fonte sem preload");
  c(response.headers.get("x-middleware") === "1", "/: o proxy (ex-middleware) não rodou");
  c(/<title>Blog de Exemplo<\/title>/.test(body), "/: título do layout");

  ({ response, body } = await text(`${base}/blog`));
  c(/3(<!-- -->)?\s*post\(s\)/.test(body), "/blog: lista");
  ({ body } = await text(`${base}/blog?q=migr`));
  c(/>1(<!-- -->)?\s*post\(s\)/.test(body), "/blog?q=migr: busca pelo searchParams no loader");

  ({ response, body } = await text(`${base}/blog/ola-mundo`));
  c(response.status === 200 && body.includes("Este blog nasceu no Next.js."), "/blog/ola-mundo: post");
  c(body.includes("<title>Olá, mundo · Blog</title>"), "/blog/ola-mundo: generateMetadata com title.template");
  ({ response, body } = await text(`${base}/blog/nao-existe`));
  // RSC: notFound() dentro do loading.tsx (um <Suspense>) pode chegar depois do status: 200 com o not-found.tsx.
  c((response.status === 404 || (label === "rsc" && response.status === 200)) && body.includes("Página não encontrada"), `/blog/nao-existe: ${response.status} (esperava 404 com not-found.tsx)`);

  ({ response } = await text(`${base}/painel`));
  c(response.status === 307 && response.headers.get("location")?.endsWith("/entrar"), `/painel: ${response.status} ${response.headers.get("location")} (redirect do proxy)`);
  ({ response } = await text(`${base}/painel`, { headers: { cookie: "sessao=1" } }));
  c(response.status === 200, `/painel com cookie: ${response.status}`);
  ({ response } = await text(`${base}/antigo/migracao`));
  c(response.status === 308 && response.headers.get("location")?.endsWith("/blog/migracao"), `/antigo/migracao: ${response.status} (redirect da config)`);
  ({ response, body } = await text(`${base}/ajuda`));
  c(response.status === 200 && body.includes("<h1>Sobre</h1>"), `/ajuda: ${response.status} (rewrite da config)`);

  ({ response, body } = await text(`${base}/api/posts?q=ola`));
  c(response.status === 200 && JSON.parse(body).total === 1, `/api/posts: ${response.status} ${body}`);
  c(response.headers.get("x-api") === "blog", "/api/posts: header da config");
  c((response.headers.get("set-cookie") ?? "").includes("visto=1"), "/api/posts: NextResponse.cookies.set");
  c(response.headers.get("x-middleware") === null, "/api/posts: o matcher do proxy deveria excluir /api");

  ({ body } = await text(`${base}/sitemap.xml`));
  c(body.includes("https://blog.exemplo.com/blog/migracao"), "/sitemap.xml");
  ({ body } = await text(`${base}/robots.txt`));
  c(body.includes("Sitemap: https://blog.exemplo.com/sitemap.xml"), "/robots.txt");
  ({ response } = await text(`${base}/favicon.ico`));
  c(response.status === 200, `/favicon.ico: ${response.status}`);
  ({ response, body } = await text(`${base}/sobre`));
  c(body.includes("Blog de Exemplo") && body.includes("carregando relógio"), "/sobre: env do next.config e loading do next/dynamic");

  // i18n: a negociação do middleware ([lang] + Accept-Language + NEXT_LOCALE) agora em Rust.
  const location = async (path, headers) => (await text(`${base}${path}`, { headers })).response.headers.get("location") ?? "";
  c((await location("/saudacao", { "accept-language": "en-US,en;q=0.9" })).endsWith("/en/saudacao"), "i18n: Accept-Language en não levou a /en/saudacao");
  c((await location("/saudacao", { "accept-language": "en", cookie: "NEXT_LOCALE=pt-BR" })).endsWith("/pt-BR/saudacao"), "i18n: o cookie NEXT_LOCALE não venceu o Accept-Language");
  c((await location("/saudacao", {})).endsWith("/pt-BR/saudacao"), "i18n: sem preferência, o defaultLocale");
  ({ body } = await text(`${base}/en/saudacao`));
  c(body.includes("Hello, visitor"), "i18n: /en/saudacao");
  ({ response, body } = await text(`${base}/pt-BR/saudacao`));
  c(response.status === 200 && body.includes("Olá, visitante"), "i18n: /pt-BR/saudacao");
  ({ response } = await text(`${base}/blog`));
  c(response.status === 200, `i18n: /blog (fora de [lang]) deveria seguir: ${response.status}`);

  // Rota interceptada: abrindo a URL direto, a página cheia.
  ({ response, body } = await text(`${base}/galeria/foto/2`));
  c(response.status === 200 && body.includes('id="foto-cheia"') && !body.includes('id="modal"'), "galeria: /galeria/foto/2 direto deveria ser a página cheia");

  // Navegador: hidratação, Link, useRouter e client-only.
  const browser = await launch(chrome);
  stops.push(() => browser.close());
  await browser.navigate(`${base}/`);
  c(await waitFor(() => browser.evaluate(HYDRATED), { timeout: 15000 }), "/: a página não hidratou");
  await browser.evaluate("window.__marca = 1");
  await browser.evaluate(`[...document.querySelectorAll("nav a")].find((a) => a.textContent === "Posts").click()`);
  c(await waitFor(() => browser.evaluate(`location.pathname === "/blog" && document.querySelector("#total")?.textContent === "3 post(s)"`), { timeout: 8000 }), "Link: não navegou para /blog");
  c((await browser.evaluate("window.__marca")) === 1, "Link: a navegação recarregou a página");
  await browser.evaluate(`(() => { const input = document.querySelector("input[name=q]"); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(input, "desemp"); input.dispatchEvent(new Event("input", { bubbles: true })); input.form.requestSubmit(); })()`);
  c(await waitFor(() => browser.evaluate(`location.search === "?q=desemp" && document.querySelector("#total")?.textContent === "1 post(s)"`), { timeout: 8000 }), "useRouter().push: a busca não navegou");
  c((await browser.evaluate("window.__marca")) === 1, "useRouter().push recarregou a página");
  await browser.navigate(`${base}/sobre`);
  await waitFor(() => browser.evaluate(HYDRATED), { timeout: 15000 });
  c(await waitFor(() => browser.evaluate(`document.querySelector("#relogio")?.textContent === "relógio pronto"`), { timeout: 8000 }), "next/dynamic com ssr: false não carregou no navegador");
  c(await waitFor(() => browser.evaluate("window.__contador === 1"), { timeout: 8000 }), "next/script inline não rodou (ou rodou duas vezes)");
  // Modal: na navegação, a foto abre no slot @modal; voltar fecha. No modo RSC, a página cheia.
  await browser.navigate(`${base}/galeria`);
  c(await waitFor(() => browser.evaluate(HYDRATED), { timeout: 15000 }), "galeria: não hidratou");
  await browser.evaluate(`document.querySelector("#foto-1").click()`);
  if (label === "rsc") {
    c(await waitFor(() => browser.evaluate(`location.pathname === "/galeria/foto/1" && !!document.querySelector("#foto-cheia")`), { timeout: 8000 }), "galeria (RSC): o link deveria abrir a página cheia");
  } else {
    c(await waitFor(() => browser.evaluate(`location.pathname === "/galeria/foto/1" && !!document.querySelector("#modal") && !!document.querySelector("#galeria")`), { timeout: 8000 }), "galeria: a foto não abriu no modal (com a lista montada)");
    c((await browser.evaluate(`document.querySelector("#galeria-layout").dataset.modal`)) === "aberto", "useSelectedLayoutSegment(\"modal\") não viu o slot aberto");
    await browser.evaluate("history.back()");
    c(await waitFor(() => browser.evaluate(`location.pathname === "/galeria" && !document.querySelector("#modal")`), { timeout: 8000 }), "galeria: voltar não fechou o modal");
    c((await browser.evaluate(`document.querySelector("#galeria-layout").dataset.modal`)) === "fechado", "useSelectedLayoutSegment(\"modal\") não viu o slot no default.tsx");
  }
  await browser.navigate(`${base}/sobre`);
  await waitFor(() => browser.evaluate(HYDRATED), { timeout: 15000 });
  const fontFamily = await browser.evaluate("getComputedStyle(document.body).fontFamily");
  c(/Inter/.test(fontFamily ?? ""), `next/font/google: font-family do body é ${fontFamily}`);
  c(browser.errors.length === 0, `erros no console: ${browser.errors.join(" | ")}`);
  c(browser.violations.length === 0, `CSP: ${browser.violations.join(" | ")}`);
  browser.close();
  stops.pop();
  stops.pop()();
}

const port = Number(portBase);

try {
  // ---------------------------------------------------------------- next-blog
  const blog = migrateApp("next-blog", join(repo, "tests/migrate/next-blog"));
  check(!existsSync(join(blog, "middleware.ts")) && existsSync(join(blog, "app/proxy.ts")), "middleware.ts não virou app/proxy.ts");
  check(!existsSync(join(blog, "next.config.ts")) && existsSync(join(blog, "oxact.config.ts")), "next.config.ts não virou oxact.config.ts");
  check(readFileSync(join(blog, "app/page.server.ts"), "utf8").includes("export const cache = { revalidate: 60 }"), "revalidate não virou cache no page.server.ts");
  check(existsSync(join(blog, "MIGRACAO.md")), "sem MIGRACAO.md");
  await checkBlog(blog, port, "ssr");

  // Só o nextCompat(), sem o codemod: o layout e a busca voltam a importar
  // next/font, next/link e next/navigation direto.
  for (const file of ["app/layout.tsx", "app/blog/busca.tsx"]) copyFileSync(join(repo, "tests/migrate/next-blog", file), join(blog, file));
  const rebuild = timed(() => execFileSync(binary, ["build", "--app", "."], { cwd: blog, stdio: ["ignore", "ignore", "inherit"] }));
  results[0].buildNextImports = Number(rebuild.seconds.toFixed(2));
  const base = `http://127.0.0.1:${port}`;
  startServer(blog, port);
  check(await waitUp(`${base}/`), "next-blog (next/* direto): o servidor não subiu");
  const { body } = await text(`${base}/`);
  check(body.includes("Últimos posts") && /rrfont-inter/.test(body), "next/* direto: layout com next/font/google e next/link");
  const direct = await launch(chrome);
  stops.push(() => direct.close());
  await direct.navigate(`${base}/blog`);
  check(await waitFor(() => direct.evaluate(HYDRATED), { timeout: 15000 }), "next/* direto: /blog não hidratou");
  await direct.evaluate(`(() => { const input = document.querySelector("input[name=q]"); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(input, "migr"); input.dispatchEvent(new Event("input", { bubbles: true })); input.form.requestSubmit(); })()`);
  check(await waitFor(() => direct.evaluate(`location.search === "?q=migr" && document.querySelector("#total")?.textContent === "1 post(s)"`), { timeout: 8000 }), "next/* direto: useRouter de next/navigation não navegou");
  check(direct.errors.length === 0, `next/* direto: erros no console: ${direct.errors.join(" | ")}`);
  direct.close();
  stops.pop();
  stops.pop()();

  // ------------------------------------------------------- next-blog com --rsc
  // As páginas async ficam como Server Components; params/searchParams no formato do Next 15.
  const rsc = migrateApp("next-blog-rsc", join(repo, "tests/migrate/next-blog"), undefined, ["--rsc"]);
  check(readFileSync(join(rsc, "oxact.config.ts"), "utf8").includes("rsc: true"), "rsc: sem rsc: true no oxact.config.ts");
  check(!existsSync(join(rsc, "app/blog/[slug]/page.server.ts")) || !readFileSync(join(rsc, "app/blog/[slug]/page.server.ts"), "utf8").includes("loader"), "rsc: a página async não deveria virar loader");
  await checkBlog(rsc, port + 2, "rsc");

  // ------------------------------------------------------------ benchmarks/next-app
  const bench = migrateApp("bench-next-app", join(repo, "benchmarks/next-app"), (dir) => {
    for (const file of readdirSync(join(repo, "benchmarks/shared"))) {
      if (file.endsWith("-page.tsx")) copyFileSync(join(repo, "benchmarks/shared", file), join(dir, "app", file));
    }
  });
  const benchPort = port + 1;
  const benchBase = `http://127.0.0.1:${benchPort}`;
  startServer(bench, benchPort);
  check(await waitUp(`${benchBase}/`), "bench-next-app: o servidor não subiu");
  for (const path of ["/", "/cache", "/leve"]) {
    const page = await text(`${benchBase}${path}`);
    check(page.response.status === 200 && page.body.includes("<title>bench</title>"), `bench ${path}: ${page.response.status}`);
  }
  const cached = await fetch(`${benchBase}/cache`);
  check(cached.headers.get("x-oxact-cache") === "HIT", `bench /cache: x-oxact-cache ${cached.headers.get("x-oxact-cache")} (revalidate → ISR)`);
  const benchBrowser = await launch(chrome);
  stops.push(() => benchBrowser.close());
  await benchBrowser.navigate(`${benchBase}/leve`);
  // Sem interatividade, o oxact não manda JS para a página (autoHydrate): só confere que renderizou.
  check(await waitFor(() => benchBrowser.evaluate("document.readyState === 'complete' && document.title === 'bench' && !!document.querySelector('main')"), { timeout: 15000 }), "bench /leve: não renderizou no navegador");
  check((await benchBrowser.evaluate("document.querySelectorAll('script[type=module]').length")) === 0, "bench /leve: página sem interatividade não deveria levar JS");
  check(benchBrowser.errors.length === 0, `bench: erros no console: ${benchBrowser.errors.join(" | ")}`);
} finally {
  for (const stop of stops.reverse()) {
    try {
      stop();
    } catch {}
  }
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
  else console.log(`apps em ${work}`);
}

console.log(JSON.stringify(results, null, 2));
if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: os apps Next migraram (SSR, RSC e só com o nextCompat()), compilaram e renderizam no navegador");
