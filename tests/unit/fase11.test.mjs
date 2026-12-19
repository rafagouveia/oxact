// Fase 11: tabela de rotas, oxact.config, metadata e cookies.
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { conflictKeys, exportsName, generateRoutesModule, scanApp } from "../../packages/vite/dist/routes.js";
import { hasRoutingRules, resolveConfig } from "../../packages/vite/dist/config.js";
import { metadataTags, resolveMetadata, staticMetadata } from "../../packages/router/dist/metadata.js";
import { parseRawHeaders, parseSetCookie, serializeCookies } from "../../packages/server/dist/headers.js";

function app(files) {
  const dir = mkdtempSync(join(tmpdir(), "rr-routes-"));
  for (const [file, content] of Object.entries({ "layout.tsx": "export default () => null;", ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content ?? "export default () => null;");
  }
  return dir;
}

test("page com [[...slug]] irmão é erro de build", () => {
  assert.throws(() => scanApp(app({ "docs/page.tsx": "", "docs/[[...slug]]/page.tsx": "" })), /catch-all opcional \/docs\/\[\[\.\.\.slug\]\] também casa \/docs/);
  assert.throws(() => scanApp(app({ "page.tsx": "", "[[...slug]]/page.tsx": "" })), /rotas em conflito/);
  assert.throws(() => scanApp(app({ "a/[...x]/page.tsx": "", "a/[[...y]]/page.tsx": "" })), /rotas em conflito/);
  assert.throws(() => scanApp(app({ "a/[x]/page.tsx": "", "a/[y]/page.tsx": "" })), /rotas em conflito/);
  assert.deepEqual(conflictKeys([{ type: "static", value: "docs" }, { type: "catchall", name: "s", optional: true }]), [
    "/docs/[[...]]",
    "/docs/[...]",
    "/docs",
  ]);
});

test("route.ts e page no mesmo segmento é erro; a ordem põe o fim antes do opcional", () => {
  assert.throws(() => scanApp(app({ "api/page.tsx": "", "api/route.ts": "" })), /page e route no mesmo segmento/);
  const scanned = scanApp(
    app({
      "page.tsx": "",
      "docs/[[...slug]]/page.tsx": "",
      "docs/guia/page.tsx": "",
      "api/eco/route.ts": "",
      "sitemap.ts": "",
      "proxy.ts": "",
    }),
  );
  assert.deepEqual(
    scanned.routes.map((r) => [r.path, r.kind]),
    [
      ["/api/eco", "route"],
      ["/docs/guia", "page"],
      ["/sitemap.xml", "file"],
      ["/docs/[[...slug]]", "page"],
      ["/", "page"],
    ],
  );
  assert.ok(scanned.proxy);
  const client = generateRoutesModule(scanned, "/", false);
  assert.ok(!client.includes("/api/eco"), "route handlers ficam fora do cliente");
  assert.match(client, /serverFirst: true/);
  const server = generateRoutesModule(scanned, "/", true);
  assert.match(server, /kind: "route"/);
  assert.match(server, /proxy: m\d+/);
});

test("detecção de exports sem avaliar o módulo", () => {
  const dir = app({ "x.ts": "export const policy = {};\nexport async function generateMetadata() {}\nexport { a as b, c };" });
  const file = join(dir, "x.ts");
  assert.ok(exportsName(file, "policy"));
  assert.ok(exportsName(file, "generateMetadata"));
  assert.ok(exportsName(file, "c"));
  assert.ok(!exportsName(file, "polic"));
});

test("oxact.config: normaliza e valida", async () => {
  const config = await resolveConfig({
    redirects: async () => [{ source: "/a", destination: "/b", permanent: true }],
    rewrites: [{ source: "/c", destination: "/d" }],
    headers: [{ source: "/(.*)", headers: [{ key: "x-a", value: "1" }] }],
    trustedProxies: ["10.0.0.0/8"],
  });
  assert.deepEqual(config.rewrites, { beforeFiles: [], afterFiles: [{ source: "/c", destination: "/d" }], fallback: [] });
  assert.equal(config.redirects[0].permanent, true);
  assert.deepEqual(config.trustedProxies, ["10.0.0.0/8"]);
  assert.ok(hasRoutingRules(config));
  await assert.rejects(resolveConfig({ redirects: [{ source: "sem-barra", destination: "/" }] }), /começar com \//);
  await assert.rejects(resolveConfig({ rewrites: [{ source: "/a", destination: "https://x.com" }] }), /caminho do app/);
  await assert.rejects(resolveConfig({ redirects: [{ source: "/a", destination: "/b", statusCode: 200 }] }), /statusCode/);
  await assert.rejects(resolveConfig({ headers: [{ source: "/a", headers: [{ key: "x" }] }] }), /key e value/);
  assert.ok(!hasRoutingRules(await resolveConfig({ headers: [] })));
});

test("metadata: template, absolute, merge raso e tags", async () => {
  const layout = { metadata: { metadataBase: "https://site.com", title: { default: "Site", template: "%s | Site" }, openGraph: { siteName: "Site" } } };
  assert.equal(staticMetadata([layout]).title, "Site");
  assert.equal(staticMetadata([layout, { metadata: { title: "Sobre" } }]).title, "Sobre | Site");
  assert.equal(staticMetadata([layout, { metadata: { title: { absolute: "Só isto" } } }]).title, "Só isto");
  const page = {
    generateMetadata: async ({ params }, parent) => ({
      title: `Post ${params.id}`,
      description: (await parent).title,
      openGraph: { title: "OG", images: [{ url: "/og.png", width: 1200, height: 630 }] },
      alternates: { canonical: "/post", languages: { en: "/en/post" } },
      robots: { index: false, follow: true, googleBot: { index: true } },
      icons: { icon: "/i.png", apple: { url: "/a.png", sizes: "180x180" } },
      twitter: { card: "summary_large_image", site: "@site" },
    }),
    viewport: { width: "device-width", initialScale: 1, themeColor: [{ color: "#000", media: "(prefers-color-scheme: dark)" }] },
  };
  const resolved = await resolveMetadata([layout, page], { params: { id: "7" }, searchParams: new URLSearchParams() });
  assert.equal(resolved.title, "Post 7 | Site");
  assert.equal(resolved.description, "Site", "parent tem a metadata dos níveis acima");
  assert.equal(resolved.openGraph.siteName, undefined, "o filho troca o openGraph inteiro (como no Next)");
  const tags = metadataTags(resolved).map(([kind, attrs]) => `${kind} ${JSON.stringify(attrs)}`);
  const has = (text) => assert.ok(tags.some((t) => t.includes(text)), `${text} em ${tags.join("\n")}`);
  has('"rel":"canonical","href":"https://site.com/post"');
  has('"hrefLang":"en","href":"https://site.com/en/post"');
  has('"property":"og:image","content":"https://site.com/og.png"');
  has('"property":"og:image:width","content":"1200"');
  has('"name":"robots","content":"noindex, follow"');
  has('"name":"googlebot","content":"index"');
  has('"rel":"apple-touch-icon","href":"https://site.com/a.png","sizes":"180x180"');
  has('"name":"twitter:card","content":"summary_large_image"');
  has('"name":"viewport","content":"width=device-width, initial-scale=1"');
  has('"name":"theme-color","content":"#000","media":"(prefers-color-scheme: dark)"');
});

test("cookies: Set-Cookie do Response vira cookie controlado", () => {
  const cookie = parseSetCookie("tema=escuro%20total; Path=/x; Max-Age=60; HttpOnly; SameSite=Strict");
  assert.deepEqual(cookie, { name: "tema", value: "escuro total", path: "/x", maxAge: 60, httpOnly: true, sameSite: "strict" });
  assert.equal(parseSetCookie("sem-igual"), null);
  const json = JSON.parse(serializeCookies([{ name: "a", value: "1", expires: new Date(1000_000), sameSite: true }]));
  assert.deepEqual(json, [{ name: "a", value: "1", expires: 1000, sameSite: "strict" }]);
  assert.equal(serializeCookies([]), "");
  const headers = parseRawHeaders("accept\ntext/html\nx-a\n1");
  assert.equal(headers.get("x-a"), "1");
  assert.equal(headers.get("accept"), "text/html");
});
