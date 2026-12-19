// Fase 15D: rotas paralelas (`@slot`), interceptadas (`(.)`), i18n e draft mode,
// de ponta a ponta, num app temporário ligado aos pacotes deste clone.
//
// - Slots: o slot sem página mantém o estado na navegação no cliente e mostra
//   o `default` no carregamento; `error.tsx` por slot.
// - Interceptação: vindo de dentro do app, a foto abre no modal (o children
//   fica com o estado); voltar fecha; recarregar abre a página cheia.
// - i18n: negociação (cookie, Accept-Language) e redirect em Rust, Link com
//   locale, hreflang, sitemap, cache separado por locale e, num segundo build
//   com um locale só, o proxy e a policy em todos os caminhos (CVE-2026-64642).
// - Draft mode: cookie assinado pelo Rust; o preview nunca entra no cache.
//
// Uso: node tests/smoke/fase15d.mjs <oxact> <chrome> [porta-base] [prod|dev|rsc|rsc-dev]
//   rsc: o mesmo app no modo RSC (interceptação e memória do slot documentadas
//        como limitação: só o carregamento e a navegação comum).
//   dev: `oxact dev` (sem ISR nem o build com um locale: só o comportamento).
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch, sleep, waitFor } from "./cdp.mjs";

const [binary, chrome, portBase = "3150", mode = "prod"] = process.argv.slice(2);
if (!binary || !chrome) {
  console.error("uso: node tests/smoke/fase15d.mjs <oxact> <chrome> [porta-base] [prod|dev|rsc|rsc-dev]");
  process.exit(2);
}
const rsc = mode.startsWith("rsc");
const dev = mode.endsWith("dev");
const repo = resolve(import.meta.dirname, "../..");
const app = mkdtempSync(join(tmpdir(), "rr-15d-"));
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
  return ok;
};
const link = (name) => `link:${join(repo, "packages", name)}`;

const config = (i18n) =>
  [
    'import { defineConfig } from "@oxact/vite";',
    `export default defineConfig({ ${rsc ? "rsc: true, " : ""}i18n: ${JSON.stringify(i18n)} });`,
  ].join("\n");

const CLIENT = rsc ? '"use client";\n' : "";
const files = {
  "package.json": JSON.stringify({
    name: "fase15d-smoke",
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
  "oxact.config.ts": config({ locales: ["pt", "en"], defaultLocale: "pt" }),
  "app/layout.tsx": [
    "export default function Layout({ children }: { children: React.ReactNode }) {",
    '  return <html lang="pt-BR"><head><meta charSet="utf-8" /></head><body>{children}</body></html>;',
    "}",
  ].join("\n"),
  // Componentes com estado (Client Components no modo RSC).
  "app/_c/contador.tsx": [
    CLIENT,
    'import { useState } from "react";',
    "export function Contador({ id }: { id: string }) {",
    "  const [n, setN] = useState(0);",
    "  return <button id={id} onClick={() => setN(n + 1)}>{n}</button>;",
    "}",
  ].join("\n"),
  "app/_c/locale.tsx": [
    CLIENT,
    'import { useLocale, usePathname } from "@oxact/client";',
    "export function Locale() {",
    "  return <p id=\"locale\">{`${useLocale()} ${usePathname()}`}</p>;",
    "}",
  ].join("\n"),
  "app/_c/quebra.tsx": [
    CLIENT,
    "export function Quebra() {",
    "  if (typeof window !== 'undefined') throw new Error('quebrou no slot');",
    "  return null;",
    "}",
  ].join("\n"),
  "app/_i18n/pt.json": JSON.stringify({ sobre: "Sobre nós" }),
  "app/_i18n/en.json": JSON.stringify({ sobre: "About us" }),
  "app/_i18n/index.ts": [
    'import { defineDictionaries } from "@oxact/server/i18n";',
    "export const dicionario = defineDictionaries({",
    '  pt: () => import("./pt.json"),',
    '  en: () => import("./en.json"),',
    "});",
  ].join("\n"),
  "app/proxy.ts": [
    // `/admin/:path*` sem o locale: vale para /pt/admin e /en/admin também.
    'export const config = { matcher: ["/admin/:path*", "/admin"] };',
    "export default function proxy(request: Request) {",
    "  if (request.headers.get('x-teste-admin') === '1') return;",
    "  return new Response('bloqueado pelo proxy', { status: 403 });",
    "}",
  ].join("\n"),
  "app/sitemap.ts": [
    'import { alternatesFor } from "@oxact/client";',
    "export default function sitemap() {",
    "  return ['/', '/sobre'].map((path) => ({ url: `https://exemplo.com${path}`, alternates: { languages: alternatesFor(path) } }));",
    "}",
  ].join("\n"),
  "app/[lang]/page.tsx": [
    'import { Link } from "@oxact/client";',
    'import { Locale } from "../_c/locale";',
    "export default function Home() {",
    "  return <main><h1>Início</h1><Locale />",
    '    <Link id="sobre" href="/sobre">sobre</Link>',
    '    <Link id="sobre-pt" href="/sobre" locale="pt">sobre em pt</Link>',
    '    <Link id="api" href="/api/preview" locale={false}>api</Link>',
    "  </main>;",
    "}",
  ].join("\n"),
  "app/[lang]/sobre/page.tsx": [
    'import { Locale } from "../../_c/locale";',
    "export default function Sobre({ data }: { data: { titulo: string; locale: string; em: number } }) {",
    '  return <main><h1 id="titulo">{data.titulo}</h1><p id="servidor">{data.locale}</p><p id="em">{data.em}</p><Locale /></main>;',
    "}",
  ].join("\n"),
  "app/[lang]/sobre/page.server.ts": [
    'import { getLocale } from "@oxact/server/headers";',
    'import { dicionario } from "../../_i18n";',
    "export const cache = { revalidate: 3600 };",
    "export async function loader() {",
    "  const t = await dicionario();",
    "  return { titulo: t.sobre, locale: getLocale(), em: Date.now() };",
    "}",
  ].join("\n"),
  "app/[lang]/admin/page.tsx": "export default function Admin() { return <h1>área admin</h1>; }\n",
  "app/[lang]/conta/layout.tsx": [
    'export const policy = { type: "authenticated" };',
    "export default function Conta({ children }: { children: React.ReactNode }) { return <>{children}</>; }",
  ].join("\n"),
  "app/[lang]/conta/page.tsx": "export default function Conta() { return <h1>minha conta</h1>; }\n",
  // Draft mode.
  "app/api/preview/route.ts": [
    'import { draftMode } from "@oxact/server/headers";',
    "export async function GET(request: Request) {",
    "  if (new URL(request.url).searchParams.get('secret') !== 's3gredo') return new Response('segredo errado', { status: 401 });",
    "  (await draftMode()).enable();",
    "  return new Response(null, { status: 307, headers: { location: '/rascunho/um' } });",
    "}",
  ].join("\n"),
  "app/api/preview/sair/route.ts": [
    'import { draftMode } from "@oxact/server/headers";',
    "export async function GET() {",
    "  (await draftMode()).disable();",
    "  return new Response('saiu');",
    "}",
  ].join("\n"),
  "app/[lang]/rascunho/[slug]/page.tsx": [
    "export default function Rascunho({ data }: { data: { draft: boolean; em: number; visto: string } }) {",
    '  return <main><h1 id="modo">{data.draft ? "rascunho" : "publicado"}</h1><p id="em">{data.em}</p><p id="visto">{data.visto}</p></main>;',
    "}",
  ].join("\n"),
  // Com um parâmetro além do locale e sem generateStaticParams: fora do SSG,
  // o cache começa vazio (o teste vê se o preview entrou nele).
  "app/[lang]/rascunho/[slug]/page.server.ts": [
    'import { draftMode } from "@oxact/server/headers";',
    'import { cache as dados } from "@oxact/server/cache";',
    "export const cache = { revalidate: 3600, tags: ['rascunhos'] };",
    "export async function loader({ params }: { params: { slug: string } }) {",
    "  const draft = (await draftMode()).isEnabled;",
    // Em preview, cache.set não pode chegar ao cache compartilhado (nem ao L2).
    "  if (draft) dados.set(`visto:${params.slug}`, 'rascunho', { ttl: 3600 });",
    "  return { draft, em: Date.now(), visto: (await dados.lookup(`visto:${params.slug}`)) ?? 'nada' };",
    "}",
  ].join("\n"),
  // revalidatePath/revalidateTag por um route handler (em preview, ignorados).
  "app/api/revalidar/route.ts": [
    'import { revalidatePath, revalidateTag } from "@oxact/server/cache";',
    "export function GET(request: Request) {",
    "  const query = new URL(request.url).searchParams;",
    "  if (query.get('path')) revalidatePath(query.get('path')!);",
    "  if (query.get('tag')) revalidateTag(query.get('tag')!);",
    "  return new Response('ok');",
    "}",
  ].join("\n"),
  // Galeria: a foto abre num modal (interceptação) ou como página cheia.
  "app/[lang]/galeria/layout.tsx": [
    "export default function Galeria({ children, modal }: { children: React.ReactNode; modal: React.ReactNode }) {",
    '  return <div id="galeria">{children}<div id="modal">{modal}</div></div>;',
    "}",
  ].join("\n"),
  "app/[lang]/galeria/page.tsx": [
    'import { Link } from "@oxact/client";',
    'import { Contador } from "../../_c/contador";',
    "export default function Lista() {",
    '  return <main id="lista"><Contador id="galeria-contador" /><Link id="foto1" href="/galeria/foto/1">foto 1</Link><Link id="foto2" href="/galeria/foto/2">foto 2</Link></main>;',
    "}",
  ].join("\n"),
  "app/[lang]/galeria/@modal/default.tsx": 'export default function Nada() { return <span id="modal-vazio" />; }\n',
  "app/[lang]/galeria/@modal/(.)foto/[id]/page.tsx": [
    "export default function Modal({ params, data }: { params: { id: string }; data: { titulo: string } }) {",
    '  return <dialog open id="modal-foto">{data.titulo} (modal {params.id})</dialog>;',
    "}",
  ].join("\n"),
  "app/[lang]/galeria/@modal/(.)foto/[id]/page.server.ts":
    "export function loader({ params }: { params: { id: string } }) { return { titulo: `Foto ${params.id}` }; }\n",
  "app/[lang]/galeria/foto/[id]/page.tsx": [
    "export default function Foto({ params }: { params: { id: string } }) {",
    '  return <h1 id="foto-cheia">Foto {params.id} (página)</h1>;',
    "}",
  ].join("\n"),
  // Painel: dois slots; o que não casa a URL mantém o estado.
  "app/[lang]/painel/layout.tsx": [
    "export default function Painel({ children, feed, equipe }: { children: React.ReactNode; feed: React.ReactNode; equipe: React.ReactNode }) {",
    '  return <div><section id="filho">{children}</section><aside id="feed">{feed}</aside><aside id="equipe">{equipe}</aside></div>;',
    "}",
  ].join("\n"),
  "app/[lang]/painel/page.tsx": [
    'import { Link } from "@oxact/client";',
    "export default function Inicio() {",
    '  return <p>painel início <Link id="config" href="/painel/config">config</Link> <Link id="quebra" href="/painel/quebra">quebra</Link></p>;',
    "}",
  ].join("\n"),
  "app/[lang]/painel/default.tsx": 'export default function D() { return <p id="filho-default">painel default</p>; }\n',
  "app/[lang]/painel/@feed/page.tsx": [
    'import { Contador } from "../../../_c/contador";',
    'export default function Feed() { return <div id="feed-pagina">feed <Contador id="feed-contador" /></div>; }',
  ].join("\n"),
  "app/[lang]/painel/@feed/default.tsx": 'export default function D() { return <p id="feed-default">feed default</p>; }\n',
  "app/[lang]/painel/@equipe/default.tsx": 'export default function D() { return <p id="equipe-default">equipe default</p>; }\n',
  "app/[lang]/painel/@equipe/error.tsx": [
    '"use client";',
    'export default function Erro() { return <p id="equipe-erro">erro no slot</p>; }',
  ].join("\n"),
  "app/[lang]/painel/@equipe/config/page.tsx":
    'export default function C({ data }: { data: { membros: number } }) { return <p id="equipe-config">{data.membros} membros</p>; }\n',
  "app/[lang]/painel/@equipe/config/page.server.ts": "export function loader() { return { membros: 3 }; }\n",
  "app/[lang]/painel/@equipe/quebra/page.tsx": [
    'import { Quebra } from "../../../../_c/quebra";',
    "export default function Q() { return <Quebra />; }",
  ].join("\n"),
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(app, file, ".."), { recursive: true });
  writeFileSync(join(app, file), content);
}

const pnpm = process.env.PNPM ?? "pnpm";
const [command, ...prefix] = pnpm.split(" ");
execFileSync(command, [...prefix, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "inherit" });

const children = [];
function start(args, env = {}) {
  const child = spawn(binary, args, {
    cwd: app,
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, OXACT_SECRET: "x".repeat(40), ...env },
  });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill();
    }
  };
  children.push(stop);
  return stop;
}

async function waitUp(url) {
  for (let i = 0; i < 300; i++) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      await response.arrayBuffer();
      return true;
    } catch {}
    await sleep(100);
  }
  return false;
}

async function get(url, headers = {}) {
  const response = await fetch(url, { redirect: "manual", headers });
  return {
    status: response.status,
    headers: response.headers,
    location: response.headers.get("location"),
    cache: response.headers.get("x-oxact-cache"),
    body: await response.text(),
  };
}

const text = (html, id) => new RegExp(`id="${id}"[^>]*>([^<]*)`).exec(html)?.[1];

/** i18n, proxy, policy, hreflang, sitemap e cache por locale (fetch). */
async function i18nChecks(base) {
  const en = { "accept-language": "en-US,en;q=0.9" };
  const root = await get(`${base}/`, en);
  check(root.status === 307 && root.location === "/en", `/ com Accept-Language en: ${root.status} ${root.location}`);
  check(root.headers.get("vary")?.includes("accept-language"), "redirect do i18n sem Vary");
  const rootPt = await get(`${base}/`, { "accept-language": "pt-BR" });
  check(rootPt.status === 200 && rootPt.body.includes("Início"), `/ em pt: ${rootPt.status}`);
  const cookie = await get(`${base}/`, { "accept-language": "pt", cookie: "OXACT_LOCALE=en" });
  check(cookie.status === 307 && cookie.location === "/en", `cookie de preferência: ${cookie.status} ${cookie.location}`);
  const canonical = await get(`${base}/pt/sobre?x=1`);
  check(canonical.status === 307 && canonical.location === "/sobre?x=1", `/pt/sobre → ${canonical.location}`);

  const home = await get(`${base}/en`);
  check(home.body.includes('href="/en/sobre"'), "Link sem o locale da página (en)");
  check(home.body.includes('id="sobre-pt" href="/sobre"'), "Link com locale=\"pt\"");
  check(home.body.includes('id="api" href="/api/preview"'), "Link com locale={false}");
  check(text(home.body, "locale") === "en /en", `useLocale/usePathname em /en: ${text(home.body, "locale")}`);

  const pt = await get(`${base}/sobre`);
  const enAbout = await get(`${base}/en/sobre`);
  check(text(pt.body, "titulo") === "Sobre nós" && text(pt.body, "servidor") === "pt", `dicionário pt: ${text(pt.body, "titulo")}`);
  check(text(enAbout.body, "titulo") === "About us" && text(enAbout.body, "servidor") === "en", "dicionário en");
  check(text(pt.body, "locale") === "pt /sobre", `usePathname sem o prefixo do padrão: ${text(pt.body, "locale")}`);
  for (const [lang, href] of [["pt", "/sobre"], ["en", "/en/sobre"], ["x-default", "/sobre"]]) {
    check(new RegExp(`<link rel="alternate" hrefLang="${lang}" href="${href}"`, "i").test(pt.body), `hreflang ${lang}`);
  }
  if (!dev) {
    // Cada locale é outra entrada do ISR (e o SSG pré-renderiza as duas).
    const ptAgain = await get(`${base}/sobre`);
    const enAgain = await get(`${base}/en/sobre`);
    check(ptAgain.cache === "HIT" && text(ptAgain.body, "em") === text(pt.body, "em"), `ISR pt: ${ptAgain.cache}`);
    check(enAgain.cache === "HIT" && text(enAgain.body, "em") === text(enAbout.body, "em"), `ISR en: ${enAgain.cache}`);
    check(text(enAgain.body, "titulo") === "About us" && text(ptAgain.body, "titulo") === "Sobre nós", "o cache misturou os locales");
  }

  const sitemap = await get(`${base}/sitemap.xml`);
  check(sitemap.body.includes('hreflang="en" href="/en/sobre"'), `sitemap sem as variantes: ${sitemap.body.slice(0, 300)}`);
  const api = await get(`${base}/api/preview?secret=errado`);
  check(api.status === 401, `route handler fora de [lang] não muda: ${api.status}`);

  // O proxy roda com e sem o locale no caminho.
  for (const path of ["/admin", "/en/admin"]) {
    const blocked = await get(`${base}${path}`);
    check(blocked.status === 403 && blocked.body.includes("bloqueado"), `proxy em ${path}: ${blocked.status}`);
  }
  const allowed = await get(`${base}/en/admin`, { "x-teste-admin": "1" });
  check(allowed.status === 200 && allowed.body.includes("área admin"), `proxy deixou passar: ${allowed.status}`);
  check((await get(`${base}/conta`)).status === 401, "policy em /conta");
  check((await get(`${base}/en/conta`)).status === 401, "policy em /en/conta");
}

/** Draft mode: o preview nunca entra no cache compartilhado. */
async function draftChecks(base) {
  const published = await get(`${base}/rascunho/um`);
  check(text(published.body, "modo") === "publicado", "rascunho sem cookie");
  const wrong = await get(`${base}/api/preview?secret=errado`);
  check(wrong.status === 401 && !wrong.headers.get("set-cookie"), "segredo errado não liga o preview");
  const on = await get(`${base}/api/preview?secret=s3gredo`);
  const setCookie = on.headers.get("set-cookie") ?? "";
  check(on.status === 307 && /^rr_draft=\d+\.[\w-]+;/.test(setCookie), `preview: ${on.status} ${setCookie}`);
  check(/HttpOnly/.test(setCookie) && /SameSite=Lax/.test(setCookie), `cookie de preview sem HttpOnly/SameSite: ${setCookie}`);
  const token = setCookie.split(";")[0];
  // Primeiro acesso de /en/rascunho/dois, em preview: se fosse para o cache,
  // o acesso público seguinte viria como HIT com "rascunho".
  const draftEn = await get(`${base}/en/rascunho/dois`, { cookie: token });
  check(text(draftEn.body, "modo") === "rascunho", "preview ligado");
  check(draftEn.headers.get("cache-control") === "private, no-store", `preview com cache-control ${draftEn.headers.get("cache-control")}`);
  check(draftEn.cache !== "HIT", "preview veio do cache");
  // /rascunho/um já está no cache (publicado): em preview, renderiza na hora.
  if (!dev) check((await get(`${base}/rascunho/um`)).cache === "HIT", "/rascunho/um deveria estar no cache");
  const draftPt = await get(`${base}/rascunho/um`, { cookie: token });
  check(text(draftPt.body, "modo") === "rascunho" && draftPt.cache !== "HIT", `preview em /rascunho/um: ${draftPt.cache}`);
  const publicEn = await get(`${base}/en/rascunho/dois`);
  check(text(publicEn.body, "modo") === "publicado", "o preview entrou no cache compartilhado");
  if (!dev) check(publicEn.cache === "MISS", `o 1º acesso público de /en/rascunho/dois deveria ser MISS: ${publicEn.cache}`);
  const forged = await get(`${base}/rascunho/um`, { cookie: "rr_draft=99999999999.abc" });
  check(text(forged.body, "modo") === "publicado", "cookie de preview forjado");
  const spoofed = await get(`${base}/rascunho/um`, { "x-oxact-draft": "1" });
  check(text(spoofed.body, "modo") === "publicado", "header x-oxact-draft do cliente");
  check(text(publicEn.body, "visto") === "nada", `cache.set do preview vazou: ${text(publicEn.body, "visto")}`);
  const off = await get(`${base}/api/preview/sair`, { cookie: token });
  check(/^rr_draft=;.*Max-Age=0/.test(off.headers.get("set-cookie") ?? ""), `sair do preview: ${off.headers.get("set-cookie")}`);
}

/** Slots e interceptação no navegador. */
async function browserChecks(base) {
  const browser = await launch(chrome);
  const at = (expression) => browser.evaluate(expression);
  const exists = (id) => at(`Boolean(document.getElementById(${JSON.stringify(id)}))`);
  const content = (id) => at(`document.getElementById(${JSON.stringify(id)})?.textContent ?? null`);
  const click = (id) => at(`document.getElementById(${JSON.stringify(id)}).click()`);
  const until = (fn, timeout = 8000) => waitFor(fn, { timeout, interval: 30 });
  const hydrated = () => until(async () => (await at("document.readyState")) === "complete" && (await sleep(400), true));
  try {
    // Painel: o slot que não casa a URL mantém o estado.
    await browser.navigate(`${base}/painel`);
    await until(() => exists("feed-contador"));
    await hydrated();
    check(await exists("equipe-default"), "equipe sem página: default no carregamento");
    for (let i = 0; i < 3; i++) await click("feed-contador");
    check((await content("feed-contador")) === "3", "contador do feed");
    await click("config");
    check(Boolean(await until(() => exists("equipe-config"))), "slot equipe com a página config");
    check((await content("equipe-config")) === "3 membros", "dados do loader do slot");
    check(await exists("filho-default"), "children com o default.tsx (URL só do slot)");
    if (rsc) {
      // Modo RSC: sem memória do slot na navegação (documentado).
      check(await exists("feed-default"), "RSC: o feed vai para o default");
    } else {
      check((await content("feed-contador")) === "3", "o feed perdeu o estado na navegação");
    }
    check((await at("location.pathname")) === "/painel/config", "URL do painel");
    await browser.navigate(`${base}/painel/config`);
    await until(() => exists("equipe-config"));
    check(await exists("feed-default"), "recarregando: o feed mostra o default");
    if (!rsc) {
      // error.tsx do slot: o erro fica no slot; o resto continua.
      await browser.navigate(`${base}/painel`);
      await until(() => exists("feed-contador"));
      await hydrated();
      await click("quebra");
      check(Boolean(await until(() => exists("equipe-erro"))), "error.tsx do slot");
      check(await exists("feed-pagina"), "o erro do slot derrubou o feed");
      browser.errors.length = 0;
    }

    // Galeria: interceptação.
    await browser.navigate(`${base}/galeria`);
    await until(() => exists("galeria-contador"));
    await hydrated();
    await click("galeria-contador");
    await click("galeria-contador");
    await click("foto1");
    if (rsc) {
      // Modo RSC: sem interceptação, a navegação abre a página cheia.
      check(Boolean(await until(() => exists("foto-cheia"))), "RSC: a foto abre como página");
    } else {
      check(Boolean(await until(() => exists("modal-foto"))), "a foto não abriu no modal");
      check((await content("modal-foto")) === "Foto 1 (modal 1)", `modal: ${await content("modal-foto")}`);
      check((await at("location.pathname")) === "/galeria/foto/1", "URL do modal");
      check(await exists("lista"), "a lista sumiu com o modal aberto");
      check((await content("galeria-contador")) === "2", "o children perdeu o estado com o modal");
      // Voltar fecha o modal; avançar reabre.
      await at("history.back()");
      check(Boolean(await until(async () => (await exists("modal-vazio")) && !(await exists("modal-foto")))), "voltar não fechou o modal");
      check((await at("location.pathname")) === "/galeria", "URL depois de voltar");
      check((await content("galeria-contador")) === "2", "voltar perdeu o estado");
      await at("history.forward()");
      check(Boolean(await until(() => exists("modal-foto"))), "avançar não reabriu o modal");
      // Recarregar a URL do modal abre a página cheia.
      await at("location.reload()");
      check(Boolean(await until(() => exists("foto-cheia"))), "recarregar não abriu a página cheia");
      check(!(await exists("lista")), "a página cheia veio com a lista");
    }
    await browser.navigate(`${base}/galeria/foto/2`);
    check(Boolean(await until(() => exists("foto-cheia"))), "abrir a URL direto: página cheia");

    // i18n na navegação no cliente: o Link leva o locale.
    await browser.navigate(`${base}/en`);
    await until(() => exists("sobre"));
    await hydrated();
    await click("sobre");
    check(Boolean(await until(async () => (await content("titulo")) === "About us")), "navegação no cliente em en");
    check((await at("location.pathname")) === "/en/sobre", "URL em en");
    check(browser.errors.length === 0, `erros no navegador: ${browser.errors.join(" | ")}`);
  } finally {
    browser.close();
  }
}

/** Um token de preview válido (o route handler liga o draft mode). */
async function previewToken(base) {
  const on = await get(`${base}/api/preview?secret=s3gredo`);
  return (on.headers.get("set-cookie") ?? "").split(";")[0];
}

/**
 * Cache compartilhado (L2): o preview nunca lê nem grava nele e não publica
 * invalidação; cada locale é outra chave, também na propagação. `replica`
 * sobe outra instância no mesmo store (Redis: as duas juntas; disco: depois
 * de parar a primeira).
 */
async function l2Checks(name, a, replica) {
  const token = await previewToken(a.base);
  // Só o preview visita /en/rascunho/l2-preview; o público visita l2-publico.
  const draft = await get(`${a.base}/en/rascunho/l2-preview`, { cookie: token });
  check(text(draft.body, "modo") === "rascunho", `${name}: preview`);
  const first = await get(`${a.base}/en/rascunho/l2-publico`);
  check(first.cache === "MISS", `${name}: 1º acesso público ${first.cache}`);
  const pt = await get(`${a.base}/rascunho/l2-publico`);
  check(pt.cache === "MISS" && text(pt.body, "em") !== text(first.body, "em"), `${name}: pt e en são chaves diferentes`);
  // O ISR grava no fim do corpo; o L2, logo depois.
  await sleep(300);
  // revalidateTag em preview não invalida nada (nem nas outras réplicas).
  const ignored = await get(`${a.base}/api/revalidar?tag=rascunhos`, { cookie: token });
  check(ignored.status === 200, `${name}: revalidar em preview ${ignored.status}`);
  const b = await replica();
  const hit = await get(`${b.base}/en/rascunho/l2-publico`);
  check(hit.cache === "HIT" && text(hit.body, "em") === text(first.body, "em"), `${name}: o L2 não serviu a outra instância: ${hit.cache}`);
  const ptHit = await get(`${b.base}/rascunho/l2-publico`);
  check(ptHit.cache === "HIT" && text(ptHit.body, "em") === text(pt.body, "em"), `${name}: pt no L2 ${ptHit.cache}`);
  const never = await get(`${b.base}/en/rascunho/l2-preview`);
  check(never.cache === "MISS" && text(never.body, "modo") === "publicado", `${name}: o preview entrou no L2: ${never.cache}`);
  check(text(never.body, "visto") === "nada", `${name}: cache.set do preview chegou ao L2: ${text(never.body, "visto")}`);
  // revalidatePath sem locale derruba cada locale, aqui e na outra réplica.
  await sleep(300);
  await get(`${b.base}/api/revalidar?path=/rascunho/l2-publico`);
  await sleep(300); // pub/sub
  // A versão antiga sumiu das duas instâncias (a primeira a renderizar de novo
  // grava no L2, então a outra pode já vir com HIT da versão nova).
  const old = { "/rascunho/l2-publico": text(pt.body, "em"), "/en/rascunho/l2-publico": text(first.body, "em") };
  for (const [base, label] of a.alive ? [[a.base, "A"], [b.base, "B"]] : [[b.base, "B"]]) {
    for (const path of Object.keys(old)) {
      const after = await get(`${base}${path}`);
      check(text(after.body, "em") !== old[path], `${name}: revalidatePath não derrubou ${path} em ${label}: ${after.cache}`);
    }
  }
  b.stop();
}

/** Segundo build: um locale só. O proxy e a policy em todos os caminhos. */
async function singleLocale(base) {
  for (const path of ["/admin", "/admin/x"]) {
    const response = await get(`${base}${path}`);
    check(response.status === 403, `um locale: proxy em ${path}: ${response.status}`);
  }
  for (const [path, location] of [["/pt/admin", "/admin"], ["/pt/admin/x", "/admin/x"], ["/pt/conta", "/conta"]]) {
    const response = await get(`${base}${path}`);
    check(response.status === 307 && response.location === location, `um locale: ${path} → ${response.status} ${response.location}`);
  }
  for (const path of ["/%70t/admin", "/PT/admin", "/pt%2Fadmin"]) {
    const response = await get(`${base}${path}`);
    check(response.status !== 200 || !response.body.includes("área admin"), `um locale: ${path} pulou o proxy`);
  }
  check((await get(`${base}/conta`)).status === 401, "um locale: policy em /conta");
  const home = await get(`${base}/`, { "accept-language": "en" });
  check(home.status === 200 && home.body.includes("Início"), `um locale: / ${home.status}`);
}

const numbers = [];
try {
  if (dev) {
    const port = portBase;
    const base = `http://127.0.0.1:${port}`;
    start(["dev", "--app", ".", "--port", port]);
    check(await waitUp(`${base}/sobre`), "dev não subiu");
    await i18nChecks(base);
    await draftChecks(base);
    await browserChecks(base);
  } else {
    let started = performance.now();
    execFileSync(binary, ["build", "--app", "."], { cwd: app, stdio: "inherit" });
    numbers.push(`build ${Math.round(performance.now() - started)} ms`);
    // SSG: a rota em [lang] com cache sai pré-renderizada em cada locale.
    const prerendered = JSON.parse(readFileSync(join(app, "dist/server/prerender/manifest.json"), "utf8")).map((p) => p.meta.url);
    for (const url of ["/pt/sobre", "/en/sobre"]) check(prerendered.includes(url), `SSG sem ${url}: ${prerendered.join(", ")}`);
    for (const [name, env] of [
      ["HTTP padrão", {}],
      ["HTTP nos isolates", { OXACT_HTTP: "isolates" }],
    ]) {
      const port = String(Number(portBase) + children.length);
      const base = `http://127.0.0.1:${port}`;
      const stop = start(["start", "--dist", "dist", "--port", port, "--insecure-cookies"], { PORT: port, ...env });
      check(await waitUp(`${base}/sobre`), `${name}: não subiu`);
      const before = failures.length;
      await i18nChecks(base);
      await draftChecks(base);
      await browserChecks(base);
      if (failures.length > before) failures.push(`(acima: ${name})`);
      stop();
    }
    // L2 em disco: o mesmo diretório depois de um restart.
    {
      const dir = join(app, ".cache-l2");
      const up = async (offset) => {
        const port = String(Number(portBase) + offset);
        const base = `http://127.0.0.1:${port}`;
        const stop = start(["start", "--dist", "dist", "--port", port, "--insecure-cookies"], {
          PORT: port,
          OXACT_CACHE_STORE: "disk",
          OXACT_CACHE_DIR: dir,
        });
        check(await waitUp(`${base}/sobre`), `disco: não subiu em ${port}`);
        return { base, stop, alive: false };
      };
      const a = await up(2);
      await l2Checks("disco", a, async () => {
        a.stop();
        await sleep(800);
        return up(3);
      });
    }
    // L2 no Redis: duas réplicas ao mesmo tempo (pub/sub).
    if (process.env.OXACT_TEST_REDIS_URL) {
      // Prefixo próprio (config), para não ver chaves de outra execução.
      writeFileSync(
        join(app, "dist/server/oxact.json"),
        JSON.stringify({
          ...JSON.parse(readFileSync(join(app, "dist/server/oxact.json"), "utf8")),
          cache: { store: "redis", redis: { url: process.env.OXACT_TEST_REDIS_URL, prefix: `rr15d-${Date.now()}` } },
        }),
      );
      const up = async (offset) => {
        const port = String(Number(portBase) + offset);
        const base = `http://127.0.0.1:${port}`;
        const stop = start(["start", "--dist", "dist", "--port", port, "--insecure-cookies"], { PORT: port });
        check(await waitUp(`${base}/sobre`), `redis: não subiu em ${port}`);
        return { base, stop, alive: true };
      };
      const a = await up(6);
      await l2Checks("redis", a, () => up(7));
      a.stop();
      numbers.push("L2: disco (restart) e Redis (duas réplicas)");
    } else {
      numbers.push("L2: disco (restart); Redis pulado (sem OXACT_TEST_REDIS_URL)");
    }
    // Um locale só (CVE-2026-64642).
    writeFileSync(join(app, "oxact.config.ts"), config({ locales: ["pt"], defaultLocale: "pt" }));
    started = performance.now();
    execFileSync(binary, ["build", "--app", "."], { cwd: app, stdio: "inherit" });
    numbers.push(`build com um locale ${Math.round(performance.now() - started)} ms`);
    const port = String(Number(portBase) + 5);
    const stop = start(["start", "--dist", "dist", "--port", port], { PORT: port });
    check(await waitUp(`http://127.0.0.1:${port}/sobre`), "um locale: não subiu");
    await singleLocale(`http://127.0.0.1:${port}`);
    stop();
  }
} catch (error) {
  failures.push(error?.stack ?? String(error));
} finally {
  for (const stop of children) stop();
}

if (process.env.KEEP_APP) console.log(`app mantido em ${app}`);
else rmSync(app, { recursive: true, force: true });
if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
for (const line of numbers) console.log(`  ${line}`);
console.log(
  `OK: Fase 15D${rsc ? " no modo RSC" : ""}${dev ? " em dev" : ""} (slots, ${rsc ? "sem interceptação (limitação documentada)" : "interceptação com histórico"}, i18n${dev ? "" : ", um locale só"}, draft mode fora do cache)`,
);
