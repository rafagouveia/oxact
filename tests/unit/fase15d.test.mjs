// Fase 15D: rotas paralelas (`@slot`), interceptadas (`(.)`), i18n e o que o
// plugin e o router decidem sem servidor.
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { generateRoutesModule, scanApp } from "../../packages/vite/dist/routes.js";
import { i18nRuntime, resolveConfig } from "../../packages/vite/dist/config.js";
import { routeTypes } from "../../packages/vite/dist/typed-routes.js";
import { chooseSlots, findIntercept } from "../../packages/router/dist/slots.js";
import {
  alternatesFor,
  browserPath,
  internalPath,
  localeAlternates,
  localizeHref,
  routerPath,
  routerPathOf,
} from "../../packages/router/dist/i18n.js";

function app(files) {
  const dir = mkdtempSync(join(tmpdir(), "rr-15d-"));
  for (const [file, content] of Object.entries({ "layout.tsx": "export default () => null;", ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content ?? "export default () => null;");
  }
  return dir;
}

const galeria = {
  "page.tsx": "",
  "galeria/layout.tsx": "",
  "galeria/page.tsx": "",
  "galeria/@modal/default.tsx": "",
  "galeria/@modal/(.)foto/[id]/page.tsx": "",
  "galeria/@modal/(.)foto/[id]/page.server.ts": "export function loader() { return 1; }",
  "galeria/foto/[id]/page.tsx": "",
  "painel/layout.tsx": "",
  "painel/page.tsx": "",
  "painel/default.tsx": "",
  "painel/@feed/default.tsx": "",
  "painel/@feed/page.tsx": "",
  "painel/@feed/loading.tsx": "",
  "painel/@feed/error.tsx": "",
  "painel/@equipe/default.tsx": "",
  "painel/@equipe/config/page.tsx": "",
  "foto/[id]/page.tsx": "",
  "@raiz/default.tsx": "",
  "@raiz/(...)foto/[id]/page.tsx": "",
};

test("varre slots, default e as quatro formas de interceptação", () => {
  const scanned = scanApp(app(galeria));
  const byId = Object.fromEntries(scanned.slots.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId).sort(), ["@raiz", "galeria/@modal", "painel/@equipe", "painel/@feed"]);
  // (.) dentro de galeria/@modal: a URL é /galeria/foto/[id].
  assert.deepEqual(byId["galeria/@modal"].intercepts.map((r) => r.path), ["/galeria/foto/[id]"]);
  assert.equal(byId["galeria/@modal"].intercepts[0].intercept, true);
  assert.ok(byId["galeria/@modal"].intercepts[0].server);
  // (...) da raiz.
  assert.deepEqual(byId["@raiz"].intercepts.map((r) => r.path), ["/foto/[id]"]);
  // A página na raiz do slot casa a URL da pasta dele; loading e error do slot ficam nos níveis.
  assert.deepEqual(byId["painel/@feed"].routes.map((r) => r.path), ["/painel"]);
  assert.ok(byId["painel/@feed"].routes[0].levels[0].loading);
  // /painel/config só existe no slot: o children usa painel/default.tsx.
  const config = scanned.routes.find((r) => r.path === "/painel/config");
  assert.ok(config?.page.endsWith(join("painel", "default.tsx")));
  // (..) e (..)(..)
  const up = scanApp(
    app({
      "a/layout.tsx": "",
      "a/page.tsx": "",
      "x/page.tsx": "",
      "a/x/page.tsx": "",
      "a/@m/default.tsx": "",
      // Dentro do slot, em /a/b: (..) sobe para /a; (..)(..), para a raiz.
      "a/@m/b/(..)x/page.tsx": "",
      "a/@m/b/(..)(..)x/page.tsx": "",
    }),
  );
  assert.deepEqual(up.slots[0].intercepts.map((r) => r.path).sort(), ["/a/x", "/x"].sort());
});

test("erros de build claros", () => {
  assert.throws(() => scanApp(app({ "page.tsx": "", "@modal/page.tsx": "" })), /falta default\.tsx/);
  assert.throws(() => scanApp(app({ "a/page.tsx": "", "a/@m/default.tsx": "" })), /precisa de um layout\.tsx em a\//);
  assert.throws(
    () => scanApp(app({ "page.tsx": "", "@m/default.tsx": "", "@m/(.)foto/page.tsx": "" })),
    /intercepta \/foto, mas essa rota não existe/,
  );
  assert.throws(
    () => scanApp(app({ "page.tsx": "", "@m/default.tsx": "", "@m/extra/page.tsx": "" })),
    /existe só no slot @m .*crie \.\/default\.tsx/,
  );
  assert.throws(() => scanApp(app({ "page.tsx": "", "(.)foto/page.tsx": "" })), /fora de um slot/);
  assert.throws(() => scanApp(app({ "page.tsx": "", "@children/default.tsx": "" })), /reservado/);
  assert.throws(
    () => scanApp(app({ "page.tsx": "", "foto/page.tsx": "", "@m/default.tsx": "", "@m/(..)foto/page.tsx": "" })),
    /sobe além da raiz/,
  );
});

test("a tabela gerada leva os slots (um objeto por slot) e os arquivos do default", () => {
  const dir = app(galeria);
  const scanned = scanApp(dir);
  const client = generateRoutesModule(scanned, dir, false);
  assert.match(client, /const s\d+ = \{ id: "galeria\/@modal", name: "modal"/);
  assert.match(client, /intercept: true/);
  assert.match(client, /slots: \{ "modal": s\d+ \}/);
  assert.match(client, /hasLoader: true/);
  const route = client.split("\n").find((line) => line.includes('path: "/galeria", segments'));
  assert.ok(route?.includes("galeria/@modal/default.tsx"), "o default entra nos arquivos (CSS e preload)");
  const server = generateRoutesModule(scanned, dir, true);
  assert.match(server, /server: m\d+/);
});

test("escolha dos slots: carregamento, navegação, interceptação e histórico", () => {
  const def = (path, segments, intercept = false) => ({ path, segments, intercept, levels: [], page: path, files: [] });
  const modal = {
    id: "@modal",
    name: "modal",
    default: "default",
    files: [],
    routes: [def("/", [])],
    intercepts: [def("/foto/[id]", [{ type: "static", value: "foto" }, { type: "dynamic", name: "id" }], true)],
  };
  const levels = [{ slots: { modal } }];
  // Carregamento: a página do slot que casa, senão o default.
  assert.equal(chooseSlots(levels, "/")[0].route?.path, "/");
  assert.equal(chooseSlots(levels, "/foto/1")[0].route, null, "a interceptação não vale no carregamento");
  // Navegação: sem página para a URL, o slot fica como estava.
  const kept = chooseSlots(levels, "/outra", { previous: { "@modal": { href: "/foto/1", intercept: true } } })[0];
  assert.equal(kept.route?.path, "/foto/[id]");
  assert.deepEqual(kept.params, { id: "1" });
  // Histórico: exatamente o que a entrada guardou.
  assert.equal(chooseSlots(levels, "/foto/1", { exact: { "@modal": null } })[0].route, null);
  const found = findIntercept(levels, "/foto/9");
  assert.equal(found?.slot.id, "@modal");
  assert.deepEqual(found?.match.params, { id: "9" });
  assert.equal(findIntercept(levels, "/x"), null);
});

const pt = { locales: ["pt", "en"], defaultLocale: "pt", prefixDefault: false, param: "lang", domains: [] };

afterEach(() => {
  globalThis.__OXACT_I18N__ = undefined;
});

test("i18n: as três formas do caminho e o Link", () => {
  const prefixed = { ...pt, prefixDefault: true };
  assert.equal(routerPath("/pt/sobre", pt), "/sobre");
  assert.equal(routerPath("/pt", pt), "/");
  assert.equal(routerPath("/en/sobre", pt), "/en/sobre");
  assert.equal(routerPath("/pt/sobre", prefixed), "/pt/sobre");
  assert.equal(internalPath("/sobre", {}, pt), "/pt/sobre");
  assert.equal(internalPath("/", {}, pt), "/pt");
  assert.equal(internalPath("/en/x", {}, pt), "/en/x");
  assert.equal(internalPath("/api", { isPlain: () => true }, pt), "/api");
  assert.equal(localizeHref("/sobre?a=1#b", "en", pt), "/en/sobre?a=1#b");
  assert.equal(localizeHref("/sobre", "pt", pt), "/sobre");
  assert.equal(localizeHref("/", "en", pt), "/en");
  assert.equal(localizeHref("/en/x", "pt", pt), "/en/x", "já tem locale");
  assert.equal(localizeHref("https://x.com/a", "en", pt), "https://x.com/a");
  assert.equal(localizeHref("/sobre", "pt", prefixed), "/pt/sobre");
  const domains = { ...pt, domains: [{ domain: "exemplo.com.br", defaultLocale: "pt" }, { domain: "example.com", defaultLocale: "en" }] };
  assert.equal(browserPath("/en/sobre", "example.com", domains), "/sobre");
  assert.equal(browserPath("/pt/sobre", "example.com", domains), "/pt/sobre");
  assert.equal(internalPath("/sobre", { hostname: "example.com" }, domains), "/en/sobre");
  assert.equal(routerPathOf("/sobre", "example.com", domains), "/en/sobre");
  assert.equal(routerPathOf("/sobre", "exemplo.com.br", domains), "/sobre");
  assert.equal(routerPathOf("/pt/sobre", undefined, pt), "/sobre");
});

test("i18n: hreflang da rota e do sitemap", () => {
  const route = { segments: [{ type: "dynamic", name: "lang" }, { type: "static", value: "posts" }, { type: "dynamic", name: "slug" }] };
  assert.deepEqual(localeAlternates(route, { lang: "en", slug: "a b" }, pt), {
    pt: "/posts/a%20b",
    en: "/en/posts/a%20b",
    "x-default": "/posts/a%20b",
  });
  assert.equal(localeAlternates({ segments: [{ type: "static", value: "api" }] }, {}, pt), null);
  const domains = { ...pt, domains: [{ domain: "example.com", defaultLocale: "en" }] };
  assert.deepEqual(alternatesFor("/sobre", domains), { pt: "/sobre", en: "https://example.com/sobre", "x-default": "/sobre" });
});

test("i18n na config: validação e o que vai ao navegador", async () => {
  await assert.rejects(resolveConfig({ i18n: { locales: [], defaultLocale: "pt" } }), /pelo menos um locale/);
  await assert.rejects(resolveConfig({ i18n: { locales: ["pt"], defaultLocale: "en" } }), /não está em i18n\.locales/);
  await assert.rejects(resolveConfig({ i18n: { locales: ["p t"], defaultLocale: "p t" } }), /inválido/);
  await assert.rejects(
    resolveConfig({ i18n: { locales: ["pt"], defaultLocale: "pt", domains: [{ domain: "x.com:80", defaultLocale: "pt" }] } }),
    /só o host/,
  );
  const config = await resolveConfig({ i18n: { locales: ["pt", "en"], defaultLocale: "pt", cookie: "LANG" } });
  assert.deepEqual(config.i18n, {
    locales: ["pt", "en"],
    defaultLocale: "pt",
    prefixDefault: false,
    localeDetection: true,
    cookie: "LANG",
    param: "lang",
    domains: [],
  });
  const runtime = i18nRuntime(config);
  assert.match(runtime, /__OXACT_I18N__ = \{"locales":\["pt","en"\]/);
  assert.doesNotMatch(runtime, /LANG/, "o cookie não vai ao navegador");
  assert.equal(i18nRuntime(await resolveConfig({})), "globalThis.__OXACT_I18N__ = null;");
});

test("typed routes com i18n: o locale é a união e o href aceita a forma sem locale", () => {
  const dir = app({ "[lang]/page.tsx": "", "[lang]/posts/[slug]/page.tsx": "", "api/x/route.ts": "export function GET() {}" });
  const types = routeTypes(scanApp(dir), join(dir, ".oxact"), { locales: ["pt", "en"], param: "lang" });
  assert.match(types, /"\/\[lang\]\/posts\/\[slug\]": \{\n {6}kind: "page";\n {6}params: \{ "lang": "pt" \| "en"; "slug": string \};/);
  assert.match(types, /href: `\/\$\{"pt" \| "en"\}\/posts\/\$\{string\}` \| `\/posts\/\$\{string\}`;/);
  assert.ok(types.includes('"/[lang]": {\n      kind: "page";\n      params: { "lang": "pt" | "en" };\n      href: `/${"pt" | "en"}` | `/`;'));
});
