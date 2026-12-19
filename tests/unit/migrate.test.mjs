// Codemod `oxact migrate` (@oxact/migrate): páginas, "use cache",
// middleware, next.config, convenções de arquivo e o diff.
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parseAst } from "vite";
import { matcherSource, migrate, migrateSource, Report, unifiedDiff } from "../../packages/migrate/dist/index.js";
import { splitPage } from "../../packages/migrate/dist/pages.js";
import { convertMiddleware } from "../../packages/migrate/dist/middleware.js";
import { translateNextConfig } from "../../packages/migrate/dist/next-config.js";
import { wrapPageProps } from "../../packages/migrate/dist/props.js";
import { nextPageProps } from "../../packages/next/dist/page.js";

const valid = (code, lang = "tsx") => parseAst(code, { lang });

function app(files) {
  const dir = mkdtempSync(join(tmpdir(), "rr-migrate-unit-"));
  for (const [file, content] of Object.entries({
    "package.json": JSON.stringify({ name: "x", scripts: { dev: "next dev -p 4000", build: "next build", lint: "next lint" }, dependencies: { next: "16.4.6", react: "19.3.1" } }),
    ...files,
  })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

test("página async vira loader; generateMetadata e revalidate vão para o page.server", () => {
  const code = [
    'import type { Metadata } from "next";',
    'import { notFound } from "next/navigation";',
    'import { db } from "@/lib/db";',
    'import { Card } from "./card";',
    "",
    "async function carregar(id: string) {",
    "  return db.get(id);",
    "}",
    "",
    "export const revalidate = 30;",
    'export const runtime = "edge";',
    "",
    "export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {",
    "  const { id } = await params;",
    "  return { title: (await carregar(id)).nome };",
    "}",
    "",
    "export default async function Produto({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ aba?: string }> }) {",
    "  const { id } = await params;",
    "  const { aba } = await searchParams;",
    "  const data = await carregar(id);",
    "  if (!data) notFound();",
    "  return <Card produto={data} aba={aba} />;",
    "}",
  ].join("\n");
  const report = new Report();
  const { page, server } = splitPage(code, "app/p/[id]/page.tsx", { rsc: false, js: false }, report);
  valid(page);
  valid(server, "ts");
  // A página: sem async, sem os imports de servidor, com os dados em `loaderData` (o código já usa `data`).
  assert.match(page, /^import type \{ Data \} from "\.\/page\.server";/);
  assert.match(page, /export default function Produto\(\{ data: loaderData \}: \{ data: Data \}\) \{\n {2}const \{ data, aba \} = loaderData;\n {2}return <Card/);
  assert.doesNotMatch(page, /@\/lib\/db|notFound|carregar|revalidate|runtime|generateMetadata/);
  assert.match(page, /import \{ Card \} from "\.\/card";/);
  // O page.server: imports, a função auxiliar, o cache e o loader.
  assert.match(server, /import \{ notFound \} from "next\/navigation";/);
  assert.match(server, /import \{ db \} from "@\/lib\/db";/);
  assert.match(server, /async function carregar\(id: string\)/);
  assert.match(server, /export const cache = \{ revalidate: 30 \};/);
  assert.match(server, /export async function generateMetadata/);
  assert.match(server, /export async function loader\(args: LoaderArgs\) \{/);
  assert.match(server, /const \{ params, searchParams \} = nextPageProps\(args\);/);
  assert.match(server, /import \{ nextPageProps \} from "@oxact\/next\/page";/);
  assert.match(server, /return \{ data, aba \};/);
  assert.doesNotMatch(server, /Card/);
  assert.ok(report.entries.some((entry) => entry.message.includes('runtime = "edge" removido')));
});

test("páginas que não dá para converter ficam como estão, com edição manual", () => {
  const report = new Report();
  const code = "export default async function P() {\n  const x = await f();\n  if (!x) return <p>nada</p>;\n  return <p>{x}</p>;\n}\n";
  const { page, server } = splitPage(code, "app/page.tsx", { rsc: false, js: false }, report);
  assert.equal(page, code);
  assert.equal(server, null);
  assert.match(report.entries[0].message, /mais de um return/);
  // Modo RSC: a página async fica.
  const rsc = splitPage("export default async function P() { const x = await f(); return <p>{x}</p>; }", "app/page.tsx", { rsc: true, js: false }, new Report());
  assert.equal(rsc.server, null);
  // "use client": nada muda.
  const client = '"use client";\nexport default function P() { return null; }\n';
  assert.equal(splitPage(client, "app/page.tsx", { rsc: false, js: false }, new Report()).page, client);
});

test("config sem equivalente sai do page.tsx mesmo sem page.server", () => {
  const report = new Report();
  const { page, server } = splitPage('export const runtime = "edge";\nexport const revalidate = 0;\n\nexport default function P() {\n  return null;\n}\n', "app/page.tsx", { rsc: false, js: false }, report);
  assert.equal(server, null);
  assert.equal(page, "export default function P() {\n  return null;\n}\n");
});

test("nextPageProps: params e searchParams como no Next 15 (await, use e acesso direto)", async () => {
  const props = nextPageProps({ params: { slug: "a" }, searchParams: new URLSearchParams("q=x&tag=1&tag=2"), data: 1 });
  assert.equal(props.params.slug, "a");
  assert.deepEqual({ ...(await props.params) }, { slug: "a" });
  assert.equal((await props.searchParams).q, "x");
  assert.deepEqual(props.searchParams.tag, ["1", "2"]);
  assert.equal(props.params.status, "fulfilled", "use() lê sem suspender");
  assert.equal(props.data, 1);
});

test("wrapPageProps: página, layout e generateMetadata", () => {
  const code = 'export default function P({ params, searchParams }: Props) {\n  const { q } = use(searchParams);\n  return q;\n}\nexport const generateMetadata = (props) => ({ title: props.params.slug });\n';
  const { code: out, wrapped } = wrapPageProps(code, "app/page.tsx", ["default", "generateMetadata"]);
  assert.deepEqual(wrapped, ["default", "generateMetadata"]);
  assert.match(out, /^import \{ nextPageProps \} from "@oxact\/next\/page";\n/);
  assert.match(out, /export default function P\(__nextProps: Props\) \{\n {2}const \{ params, searchParams \} = nextPageProps\(__nextProps\);/);
  assert.match(out, /generateMetadata = \(__nextProps\) => \{\n {2}const props = nextPageProps\(__nextProps\);\n {2}return \(\{ title: props\.params\.slug \}\);\n\};/);
  valid(out);
  // Sem params/searchParams: nada muda.
  const plain = "export default function P({ children }) { return children; }\n";
  assert.equal(wrapPageProps(plain, "app/layout.tsx", ["default"]).code, plain);
});

test("página .jsx: loader sem tipos", () => {
  const code = 'import { lista } from "../lib";\nexport default async function P() {\n  const itens = await lista();\n  return <ul>{itens.map((i) => <li key={i}>{i}</li>)}</ul>;\n}\n';
  const { page, server } = splitPage(code, "app/page.jsx", { rsc: false, js: true }, new Report());
  assert.match(page, /export default function P\(\{ data \}\) \{\n {2}const \{ itens \} = data;/);
  assert.match(server, /export async function loader\(args\) \{/);
  assert.doesNotMatch(server, /LoaderArgs|export type Data/);
  valid(page, "jsx");
  valid(server, "jsx");
});

test('"use cache" fica (é nativo); cacheLife/cacheTag passam para @oxact/server/cache; o que seria erro de build é apontado', () => {
  const code = [
    'import { cacheLife, cacheTag } from "next/cache";',
    'import { cookies } from "next/headers";',
    "export const produto = async (id: string) => {",
    '  "use cache";',
    "  cacheLife({ revalidate: 120 });",
    '  cacheTag("produtos");',
    "  return buscar(id);",
    "};",
    "export function Lista() {",
    '  "use cache";',
    "  return <ul />;",
    "}",
    "export async function doUsuario() {",
    '  "use cache";',
    "  return (await cookies()).get(\"tema\");",
    "}",
    "export async function privado() {",
    '  "use cache: private";',
    "  return 1;",
    "}",
    "export function externa() {",
    "  async function interna() {",
    '    "use cache";',
    "    return 1;",
    "  }",
    "  return interna;",
    "}",
  ].join("\n");
  const report = new Report();
  const result = migrateSource(code, "lib/dados.tsx", "app", {}, report);
  assert.match(result.code, /"use cache";\n {2}cacheLife\(\{ revalidate: 120 \}\);/, "a diretiva fica");
  assert.match(result.code, /import \{ cacheLife, cacheTag \} from "@oxact\/server\/cache";/);
  const by = (kind) => report.entries.filter((entry) => entry.kind === kind).map((entry) => entry.message).join("\n");
  assert.match(by("auto"), /"use cache" em produto: nativo/);
  assert.match(by("auto"), /"use cache" em Lista: nativo .*cache de fragmento/);
  assert.match(by("manual"), /doUsuario lê cookies\(\)/);
  assert.match(by("manual"), /"use cache: private" em privado não existe/);
  assert.match(by("manual"), /interna, que não está no nível do módulo/);
  const top = new Report();
  migrateSource('"use cache";\nexport async function a() { return 1; }\n', "lib/a.ts", "app", {}, top);
  assert.match(top.entries.map((entry) => entry.message).join(), /no topo do arquivo é erro de build/);
});

test("experimental_ppr vira ppr no page.server; no modo RSC, edição manual", () => {
  const code = "export const experimental_ppr = true;\nexport default function P() { return null; }\n";
  const { server } = splitPage(code, "app/vitrine/page.tsx", { rsc: false, js: false }, new Report());
  assert.match(server, /export const ppr = true;/);
  const report = new Report();
  const rsc = splitPage(code, "app/vitrine/page.tsx", { rsc: true, js: false }, report);
  assert.equal(rsc.server, null);
  assert.ok(report.entries.some((entry) => entry.kind === "manual" && /modo RSC, PPR é erro de build/.test(entry.message)));
});

test("matcher do Next em JS: o mesmo padrão do Rust, agora com lookahead", () => {
  const classic = new RegExp(matcherSource("/((?!api|_next/static|_next/image|favicon.ico).*)"));
  assert.ok(classic.test("/blog/x"));
  assert.ok(classic.test("/"));
  assert.ok(!classic.test("/api/posts"));
  assert.ok(!classic.test("/favicon.ico"));
  const painel = new RegExp(matcherSource("/painel/:path*"));
  assert.ok(painel.test("/painel") && painel.test("/painel/a/b") && !painel.test("/painelx"));
  assert.ok(new RegExp(matcherSource("/post/:id(\\d+)")).test("/post/12"));
  assert.ok(!new RegExp(matcherSource("/post/:id(\\d+)")).test("/post/ab"));
});

test("middleware → proxy: export renomeado, imports relativos e matcher", () => {
  const report = new Report();
  const simples = convertMiddleware(
    'import { auth } from "./lib/auth";\nexport async function middleware(req) {\n  return auth(req);\n}\nexport const config = { matcher: ["/painel/:path*"] };\n',
    "src/middleware.ts",
    "src/app/proxy.ts",
    report,
  );
  assert.match(simples, /from "\.\.\/lib\/auth"/);
  assert.match(simples, /export async function proxy\(req\)/);
  assert.match(simples, /matcher: \["\/painel\/:path\*"\]/);
  const comLookahead = convertMiddleware(
    'export default function middleware(req) { return; }\nexport const config = { matcher: "/((?!_next).*)" };\n',
    "middleware.js",
    "app/proxy.js",
    report,
  );
  valid(comLookahead, "jsx");
  assert.match(comLookahead, /^function nextMiddleware\(req\)/);
  assert.doesNotMatch(comLookahead, /export const config/);
  assert.match(comLookahead, /export function proxy\(request\) \{\n {2}if \(!NEXT_MATCHER\.some/);
});

test("next.config: campos traduzidos, avisos e bloqueios", async () => {
  const report = new Report();
  const out = await translateNextConfig(
    {
      redirects: async () => [{ source: "/a", destination: "/b", permanent: false, basePath: false }],
      rewrites: async () => ({ beforeFiles: [{ source: "/x", destination: "https://externo.com/x" }], afterFiles: [{ source: "/y", destination: "/z" }] }),
      images: { domains: ["cdn.ex.com"], remotePatterns: [new URL("https://img.ex.com/fotos/**")], formats: ["image/avif"] },
      trailingSlash: true,
      env: { A: 1 },
      output: "export",
      basePath: "/docs",
      compress: false,
      experimental: { ppr: true },
      serverRuntimeConfig: { segredo: "x" },
      publicRuntimeConfig: { site: "y" },
      cacheComponents: true,
      algoNovo: 1,
    },
    report,
  );
  assert.deepEqual(out.config.redirects, [{ source: "/a", destination: "/b", permanent: false }]);
  assert.deepEqual(out.config.rewrites, { afterFiles: [{ source: "/y", destination: "/z" }] });
  assert.deepEqual(out.config.images.remotePatterns, [{ hostname: "cdn.ex.com" }, { protocol: "https", hostname: "img.ex.com", pathname: "/fotos/**" }]);
  assert.equal(out.config.trailingSlash, true);
  assert.deepEqual(out.config.server, { compression: false });
  assert.deepEqual(out.env, { A: "1" });
  assert.equal(out.output, "export");
  const by = (kind) => report.entries.filter((entry) => entry.kind === kind).map((entry) => entry.message).join("\n");
  assert.match(by("blocker"), /basePath/);
  assert.match(by("manual"), /proxy reverso/);
  assert.match(by("change"), /algoNovo: campo desconhecido/);
  assert.match(by("change"), /experimental ignorado/);
  assert.match(by("change"), /experimental\.ppr: no oxact o PPR é por página/);
  assert.match(by("change"), /cacheComponents ignorado: no oxact o PPR é por página/);
  assert.match(by("manual"), /serverRuntimeConfig não existe/);
  assert.match(by("manual"), /publicRuntimeConfig não existe/);
});

test("migrate(): convenções de arquivo, package.json, vite.config e o relatório", async () => {
  const dir = app({
    "next.config.mjs": "export default (phase) => ({ output: 'standalone', images: { unoptimized: true } });",
    "postcss.config.js": "module.exports = { plugins: {} };",
    "tsconfig.json": '{ "compilerOptions": { "jsx": "preserve", "plugins": [{ "name": "next" }], }, // comentário\n "include": ["next-env.d.ts", "**/*.tsx"] }',
    "next-env.d.ts": "/// <reference types=\"next\" />",
    "src/app/layout.tsx": "export default async function L({ children }) { const x = await f(); return <html><body>{children}</body></html>; }",
    "src/app/template.tsx": "export default function T({ children }) { return <div>{children}</div>; }",
    "src/app/blog/template.tsx": "export default function T({ children }) { return children; }",
    "src/app/blog/page.tsx": "export default function B() { return null; }",
    "src/app/icon.png": "png",
    "src/app/opengraph-image.tsx": "export default function I() { return null; }",
    "src/app/@modal/page.tsx": "export default function M() { return null; }",
    "src/app/page.tsx": 'import Head from "next/head";\nexport default function P() { return <p>{process.env.SEGREDO}</p>; }',
    "pages/antiga.tsx": "export default function A() { return null; }",
    "src/app/cron/route.ts": "export async function GET() { return new Response(null); }",
    "vercel.json": JSON.stringify({ crons: [{ path: "/cron", schedule: "0 5 * * *" }] }),
  });
  const { report, changes, project } = await migrate({ dir });
  const by = (kind) => report.entries.filter((entry) => entry.kind === kind).map((entry) => `${entry.file}: ${entry.message}`).join("\n");
  assert.match(by("blocker"), /pages: Pages Router/);
  assert.match(by("blocker"), /opengraph-image\.tsx/);
  assert.match(by("auto"), /src\/app\/@modal: rota paralela/);
  assert.match(by("blocker"), /next\/head/);
  assert.match(by("manual"), /layout async/);
  assert.match(by("manual"), /template\.tsx junto de layout\.tsx/);
  assert.match(by("manual"), /icons\.icon/);
  assert.match(by("manual"), /process\.env\.SEGREDO/);
  assert.match(by("manual"), /next lint/);
  assert.match(by("manual"), /src\/app\/cron: app\/cron\/ é reservado às tarefas agendadas/);
  assert.match(by("manual"), /Vercel Cron 0 5 \* \* \* → \/cron: crie app\/cron\/<nome>\.ts/);
  assert.ok(project.exists("src/app/blog/layout.tsx") && !project.exists("src/app/blog/template.tsx"), "template sem layout → layout");
  const files = changes.map((change) => change.path);
  assert.ok(files.includes("public/icon.png"), "icon.png → public/");
  assert.ok(files.includes("postcss.config.cjs"), "config CommonJS → .cjs");
  const pkg = JSON.parse(project.read("package.json"));
  assert.equal(pkg.scripts.dev, "oxact dev --port 4000");
  assert.equal(pkg.scripts.build, "oxact build --binary dist/app");
  assert.equal(pkg.scripts.lint, undefined);
  assert.equal(pkg.dependencies.next, undefined);
  assert.equal(pkg.type, "module");
  assert.match(project.read("vite.config.ts"), /oxact\(\{ appDir: "src\/app" \}\)/);
  assert.match(project.read("oxact.config.ts"), /images: \{ unoptimized: true \}/);
  const tsconfig = JSON.parse(project.read("tsconfig.json"));
  assert.equal(tsconfig.compilerOptions.jsx, "react-jsx");
  assert.equal(tsconfig.compilerOptions.plugins, undefined);
  assert.deepEqual(tsconfig.include, [".oxact/*.d.ts", "oxact-env.d.ts", "**/*.tsx"]);
  assert.equal(project.read("next-env.d.ts"), null);
  assert.ok(report.manualEdits >= 9);
});

test("i18n: next.config (Pages Router) e o padrão [lang] + middleware de Accept-Language", async () => {
  const report = new Report();
  const out = await translateNextConfig({ i18n: { locales: ["pt", "en"], defaultLocale: "pt", localeDetection: false, domains: [{ domain: "ex.com.br", defaultLocale: "pt" }] } }, report);
  assert.deepEqual(out.config.i18n, { locales: ["pt", "en"], defaultLocale: "pt", cookie: "NEXT_LOCALE", localeDetection: false, domains: [{ domain: "ex.com.br", defaultLocale: "pt" }] });
  assert.ok(report.entries.some((entry) => entry.kind === "manual" && /app\/\[lang\]/.test(entry.message)));

  // Middleware só de idioma: sai; as rewrites ficam como estão (o i18n do Rust respeita as afterFiles).
  const negotiation = [
    'import { NextResponse } from "next/server";',
    'import { i18n } from "./i18n-config";',
    "function getLocale(request) { return request.headers.get('accept-language')?.startsWith('en') ? 'en' : i18n.defaultLocale; }",
    "export function middleware(request) {",
    "  const { pathname } = request.nextUrl;",
    "  if (i18n.locales.some((locale) => pathname.startsWith(`/${locale}/`) || pathname === `/${locale}`)) return;",
    "  return NextResponse.redirect(new URL(`/${getLocale(request)}${pathname}`, request.url));",
    "}",
  ].join("\n");
  const only = app({
    "next.config.mjs": "export default { rewrites: async () => [{ source: '/a', destination: '/b' }] };",
    "i18n-config.ts": 'export const i18n = { defaultLocale: "en", locales: ["en", "de"] } as const;',
    "middleware.ts": negotiation,
    "app/layout.tsx": "export default function L({ children }) { return children; }",
    "app/[locale]/page.tsx": "export default function P() { return null; }",
  });
  const first = await migrate({ dir: only });
  assert.equal(first.project.read("middleware.ts"), null);
  assert.equal(first.project.read("app/proxy.ts"), null, "middleware só de idioma não vira proxy");
  const config = first.project.read("oxact.config.ts");
  assert.match(config, /i18n: \{\n {4}locales: \["en", "de"\],\n {4}defaultLocale: "en",\n {4}prefixDefault: true,\n {4}param: "locale",\n {2}\}/);
  assert.match(config, /rewrites: \[\{ source: "\/a", destination: "\/b" \}\]/);
  assert.ok(first.report.entries.some((entry) => /só negociava o idioma: removido/.test(entry.message)));

  // Middleware que faz mais coisas: fica, com o aviso; NEXT_LOCALE vira o cookie.
  const mixed = app({
    "middleware.ts": negotiation.replace("export function middleware(request) {", "export function middleware(request) {\n  if (request.nextUrl.pathname.startsWith('/painel') && !request.cookies.get('NEXT_LOCALE')) return NextResponse.redirect(new URL('/entrar', request.url));"),
    "i18n-config.ts": 'export const i18n = { defaultLocale: "en", locales: ["en", "de"] };',
    "app/layout.tsx": "export default function L({ children }) { return children; }",
    "app/[lang]/page.tsx": "export default function P() { return null; }",
  });
  const second = await migrate({ dir: mixed });
  assert.ok(second.project.read("app/proxy.ts"), "o middleware com mais lógica vira proxy");
  assert.match(second.project.read("oxact.config.ts"), /cookie: "NEXT_LOCALE"/);
  assert.ok(second.report.entries.some((entry) => /negociação de idioma do middleware: com o i18n em Rust, ela não roda mais/.test(entry.message)));
});

test("rotas paralelas e interceptadas: migram; default.tsx que falta é criado", async () => {
  const dir = app({
    "app/layout.tsx": "export default function L({ children }) { return children; }",
    "app/galeria/layout.tsx": "export default function G({ children, modal }) { return [children, modal]; }",
    "app/galeria/page.tsx": "export default function P() { return null; }",
    "app/galeria/foto/[id]/page.tsx": "export default function F() { return null; }",
    "app/galeria/@modal/(.)foto/[id]/page.tsx": "export default function M() { return null; }",
    "app/(.)solta/page.tsx": "export default function S() { return null; }",
    "app/galeria/@modal/@dentro/page.tsx": "export default function D() { return null; }",
  });
  const { report, project } = await migrate({ dir, rsc: true });
  const by = (kind) => report.entries.filter((entry) => entry.kind === kind).map((entry) => `${entry.file}: ${entry.message}`).join("\n");
  assert.match(project.read("app/galeria/@modal/default.tsx"), /return null/);
  assert.match(by("auto"), /@modal: rota paralela/);
  assert.match(by("auto"), /\(\.\)foto\/\[id\]\/page\.tsx: rota interceptada/);
  assert.match(by("change"), /modo RSC não há interceptação/);
  assert.match(by("blocker"), /\(\.\)solta\/page\.tsx: rota interceptada fora de um @slot/);
  assert.match(by("blocker"), /@slot dentro de @slot/);
});

test("diff unificado", () => {
  const diff = unifiedDiff({ path: "a.ts", before: "1\n2\n3\n4\n5\n6\n7\n8\n9\n", after: "1\n2\n3\n4\nX\n6\n7\n8\n9\n" });
  assert.equal(diff, "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+X\n 6\n 7\n 8\n");
  assert.match(unifiedDiff({ path: "n.ts", before: null, after: "x\n" }), /new file\n--- \/dev\/null\n\+\+\+ b\/n\.ts\n@@ -0,0 \+1,1 @@\n\+x/);
});

test("node:sqlite sem receita informa a revisão necessária por arquivo", () => {
  const report = new Report();
  migrateSource('import { DatabaseSync } from "node:sqlite";', "app/store.ts", "app", {}, report);
  assert.ok(report.entries.some(e => e.kind === "manual" && e.file === "app/store.ts" && e.message.includes("DATABASE_URL")));
});

test("receita SQLite confere o contrato antes de adaptar uma rota privada", async t => {
  const { createHash } = await import("node:crypto");
  const { readFileSync, rmSync } = await import("node:fs");
  const digest = source => createHash("sha256").update(source).digest("hex");
  const dir = app({
    "app/store.ts": 'import { DatabaseSync } from "node:sqlite";',
    "app/actions.ts": '"use server"; export async function logout() {}',
    "app/list/page.tsx": `import { List } from "../ui";
export default async function Page() {
  const user=await owner();
  const items=conn.prepare("SELECT title FROM items WHERE owner=? ORDER BY id").all(user).map(x=>String(x.title));
  return <List user={user} items={items}/>;
}`,
  });
  const bundle = mkdtempSync(join(tmpdir(), "rr-recipe-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bundle, { recursive: true, force: true });
  });
  const adapter = '"use server"; export const logout = reviewedLogout;';
  const recipe = join(bundle, "recipe.json");
  const page = "app/list/page.tsx", actions = "app/actions.ts", store = "app/store.ts";
  const files = Object.fromEntries([page, actions, store, "package.json"].map(path => [path, digest(readFileSync(join(dir, path)))]));
  writeFileSync(join(bundle, "actions.ts"), adapter);
  writeFileSync(recipe, JSON.stringify({ version: 1, page, actions, store, files, redirect: "/", zod: "4.6.7", adapter: digest(adapter) }));
  const result = await migrate({ dir, recipe });
  const loader = result.project.read("app/list/page.server.ts");
  assert.match(loader, /authenticated/);
  assert.match(loader, /WHERE owner=\? ORDER BY id".*session\.user/);
  assert.match(loader, /String\(row.title\)/);
  assert.equal(result.project.read(actions), adapter);
  assert.equal(result.project.read(store), null);
  assert.equal(digest(readFileSync(join(dir, actions))), files[actions]);
  writeFileSync(join(dir, store), "export const changed = true;");
  const changed = await migrate({ dir, recipe });
  assert.ok(changed.report.entries.some(e => e.file === store && e.kind === "blocker"));
  assert.deepEqual(changed.changes, []);
});

test("clone linkado aceita imports .ts com noEmit sem mudar a emissão de outros builds", async () => {
  const dir = app({ "app/page.tsx": "export default function Page(){ return null }", "tsconfig.json": '{"compilerOptions":{"noEmit":true}}' });
  const linked = await migrate({ dir, link: dir });
  assert.equal(JSON.parse(linked.project.read("tsconfig.json")).compilerOptions.allowImportingTsExtensions, true);
  const normal = await migrate({ dir });
  assert.equal(JSON.parse(normal.project.read("tsconfig.json")).compilerOptions.allowImportingTsExtensions, undefined);
});

test("a receita SQLite distribuída mantém o adaptador revisado e a rota autenticada", async () => {
  const root = join(import.meta.dirname, "../fixtures/migrate-sqlite");
  const { project, report } = await migrate({ dir: join(root, "next"), recipe: join(root, "recipe.json") });
  assert.equal(report.manualEdits, 0);
  assert.match(project.read("app/actions.ts"), /from "@oxact\/server\/actions"/);
  assert.match(project.read("app/notas/page.server.ts"), /authenticated/);
});
