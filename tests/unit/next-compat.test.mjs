// Camada next/* (@oxact/next): tabela, transformações de AST, plugin e
// os shims de servidor (NextResponse, NextRequest, next/cache, next/navigation).
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseAst } from "vite";
import { apiInfo, moduleInfo, NEXT_MODULES, unsupportedMessage } from "../../packages/next/dist/compat.js";
import { applyEdits, nextImports, removeStatement, rewriteNextImports, transformFonts, unsupportedImports } from "../../packages/next/dist/transform.js";
import { nextCompat } from "../../packages/next/dist/vite.js";
import { formatUrl } from "../../packages/next/dist/url.js";

const repo = join(import.meta.dirname, "../..");
const parse = (code, lang = "tsx") => parseAst(code, { lang });

test("todo módulo com camada de compatibilidade tem o export no package.json", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "packages/next/package.json"), "utf8"));
  for (const [name, info] of Object.entries(NEXT_MODULES)) {
    if (!info.compat) {
      assert.equal(info.status, "no", `${name} sem compat precisa ser "no"`);
      continue;
    }
    const sub = info.compat === "@oxact/next" ? "." : `./${info.compat.slice("@oxact/next/".length)}`;
    assert.ok(pkg.exports[sub], `${name}: falta "${sub}" nos exports`);
  }
  // Toda API com `native` aponta para um módulo que existe.
  for (const info of Object.values(NEXT_MODULES)) {
    for (const api of [info.default, info.anyName, ...Object.values(info.named)]) {
      if (api?.native) assert.match(api.native.module, /^@oxact\/(client|server)/);
    }
  }
});

test("tabela: status e mensagens", () => {
  assert.equal(moduleInfo("@next/font/google").name, "next/font/google");
  assert.equal(apiInfo(NEXT_MODULES["next/navigation"], "usePathname").native.name, "usePathname");
  assert.equal(apiInfo(NEXT_MODULES["next/font/google"], "Roboto_Mono").status, "diff");
  assert.match(unsupportedMessage("next/og"), /satori/);
  assert.match(unsupportedMessage("next/navigation", "useServerInsertedHTML"), /CSS-in-JS/);
});

test("imports: nativo quando a API é a mesma, camada quando há diferença, o resto fica", () => {
  const code = [
    'import type { Metadata } from "next";',
    'import Link from "next/link";',
    'import { usePathname, useRouter as useR, useServerInsertedHTML } from "next/navigation";',
    'import Form from "next/form";',
    'import * as cache from "next/cache";',
    'import { headers, draftMode } from "next/headers";',
    "export const x = 1;",
  ].join("\n");
  const { edits, items } = rewriteNextImports(parse(code));
  const out = applyEdits(code, edits);
  assert.match(out, /import type \{ Metadata \} from "@oxact\/client";/);
  assert.match(out, /import Link from "@oxact\/next\/link";/);
  assert.match(out, /import \{ usePathname \} from "@oxact\/client";/);
  assert.match(out, /import \{ useRouter as useR \} from "@oxact\/next\/navigation";/);
  assert.match(out, /import \{ useServerInsertedHTML \} from "next\/navigation";/);
  assert.match(out, /import \{ Form \} from "@oxact\/client";/);
  assert.match(out, /import \* as cache from "@oxact\/next\/cache";/);
  assert.match(out, /import \{ headers, draftMode \} from "@oxact\/server\/headers";/);
  assert.ok(items.some((item) => item.name === "useServerInsertedHTML" && item.target === null));
  // O resultado continua sendo código válido.
  parse(out);
});

test("imports não suportados viram erro com sugestão", () => {
  const problems = unsupportedImports(nextImports(parse('import { ImageResponse } from "next/og";\nimport Head from "next/head";\nimport { useServerInsertedHTML } from "next/navigation";\nimport type { NextPage } from "next";')));
  assert.equal(problems.length, 3);
  assert.match(problems[0].message, /next\/og não é suportado/);
  assert.match(problems[1].message, /metadata/);
  assert.match(problems[2].message, /useServerInsertedHTML/);
});

test("next/font/google e next/font/local viram googleFont/localFont", () => {
  const code = [
    'import { Inter, Roboto_Mono } from "next/font/google";',
    'import localFont from "next/font/local";',
    'const inter = Inter({ subsets: ["latin"], weight: "400", style: ["normal", "italic"], axes: ["slnt"] });',
    'const mono = Roboto_Mono({ subsets: ["latin"], weight: ["400", "700"], variable: "--mono" });',
    'const marca = localFont({ src: "./m.woff2", declarations: [{ prop: "x", value: "y" }] });',
  ].join("\n");
  const result = transformFonts(code, parse(code), "fontes.ts");
  const out = applyEdits(code, result.edits);
  assert.equal(result.calls, 3);
  assert.match(out, /^import \{ googleFont, localFont \} from "@oxact\/client\/font";\nconst inter/);
  assert.match(out, /googleFont\("Inter", \{ subsets: \["latin"\], weights: \["400"\], styles: \["normal", "italic"\] \}\)/);
  assert.match(out, /googleFont\("Roboto Mono", \{ subsets: \["latin"\], weights: \["400", "700"\], variable: "--mono" \}\)/);
  assert.match(out, /localFont\(\{ src: "\.\/m\.woff2" \}\)/);
  assert.equal(result.warnings.length, 2);
  parse(out);
});

test("removeStatement leva junto a linha em branco seguinte", () => {
  const code = "a();\n\nexport const runtime = 'edge';\n\nb();\n";
  const start = code.indexOf("export");
  const end = code.indexOf(";", start) + 1;
  assert.equal(applyEdits(code, [removeStatement(code, start, end)]), "a();\n\nb();\n");
});

test("nextCompat(): erro de build no que não é suportado e fontes convertidas", () => {
  const plugin = nextCompat({ env: { SITE: "x" } });
  const ctx = {
    environment: { config: { consumer: "client" } },
    error(message) {
      throw new Error(message);
    },
    warn() {},
  };
  assert.throws(() => plugin.resolveId.call(ctx, "next/og", "/app/page.tsx"), /next\/og não é suportado/);
  assert.throws(() => plugin.resolveId.call(ctx, "server-only", "/app/lib/db.ts"), /bundle do navegador/);
  assert.equal(plugin.resolveId.call({ ...ctx, environment: { config: { consumer: "server" } } }, "server-only"), "\0oxact-next:empty");
  assert.throws(
    () => plugin.transform.call(ctx, 'import { useServerInsertedHTML } from "next/navigation";\nexport default 1;', "/app/a.tsx"),
    /useServerInsertedHTML \(de next\/navigation\) não é suportado/,
  );
  const out = plugin.transform.call(ctx, 'import { Inter } from "next/font/google";\nexport const inter = Inter({ subsets: ["latin"] });', "/app/f.ts");
  assert.match(out.code, /googleFont\("Inter"/);
  const config = plugin.config({ root: "/nao-existe" }, { mode: "production", command: "build" });
  assert.equal(config.define["process.env.SITE"], '"x"');
  assert.ok(config.envPrefix.includes("NEXT_PUBLIC_"));
  const alias = config.resolve.alias.find((entry) => entry.find.test("next/link"));
  assert.equal(alias.replacement, "@oxact/next/link");
  assert.ok(!config.resolve.alias.some((entry) => entry.find.test("next/og")), "next/og não pode ter alias (cai no erro)");
});

test("Link: href como objeto do Next", () => {
  assert.equal(formatUrl({ pathname: "/busca", query: { q: "a b", tag: ["x", "y"] }, hash: "r" }), "/busca?q=a+b&tag=x&tag=y#r");
  assert.equal(formatUrl("/a"), "/a");
  assert.equal(formatUrl({ protocol: "https", host: "ex.com", pathname: "/p" }), "https://ex.com/p");
});

test("NextResponse e NextRequest sobre Response/Request", async () => {
  const { NextResponse, NextRequest } = await import("../../packages/next/dist/server.js");
  const json = NextResponse.json({ ok: true }, { status: 201 });
  json.cookies.set("tema", "escuro", { httpOnly: true, maxAge: 60 });
  json.cookies.set("a", "1");
  json.cookies.delete("velho");
  assert.equal(json.status, 201);
  assert.equal(await json.text(), '{"ok":true}');
  const lines = json.headers.getSetCookie();
  assert.deepEqual(lines, ["tema=escuro; Path=/; Max-Age=60; HttpOnly", "a=1; Path=/", "velho=; Path=/; Max-Age=0"]);
  assert.equal(json.cookies.get("a").value, "1");

  const next = NextResponse.next({ request: { headers: { "x-a": "1" } } });
  const action = next[Symbol.for("oxact.proxy.action")];
  assert.equal(action.type, "next");
  assert.equal(action.requestHeaders.get("x-a"), "1");
  const rewrite = NextResponse.rewrite(new URL("http://x/outra"));
  assert.equal(rewrite[Symbol.for("oxact.proxy.action")].url, "http://x/outra");
  const redirect = NextResponse.redirect("http://x/entrar", 308);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), "http://x/entrar");

  // Route handlers recebem um Request comum: nextUrl e cookies sob demanda.
  const request = new Request("http://x/api?q=1", { headers: { cookie: "sessao=abc; tema=%20e" } });
  assert.equal(request.nextUrl.searchParams.get("q"), "1");
  assert.equal(request.nextUrl, request.nextUrl, "nextUrl calculado uma vez");
  assert.equal(request.cookies.get("tema").value, " e");
  assert.equal(request.cookies.has("sessao"), true);
  const own = new NextRequest("http://x/b");
  assert.equal(own.nextUrl.clone().pathname, "/b");
});

test("next/cache: unstable_cache vira cache.wrap; revalidateTag ignora o perfil", async () => {
  const calls = [];
  const store = new Map();
  globalThis.__oxact_host = {
    cache: {
      get: (key) => store.get(key) ?? null,
      load: async (key) => store.get(key) ?? null,
      set: (key, json, ttl, tags) => {
        store.set(key, json);
        calls.push(["set", key, ttl, tags]);
      },
      delete() {},
      revalidate: (tags, paths) => calls.push(["revalidate", tags, paths]),
    },
  };
  try {
    const { unstable_cache, revalidateTag, revalidatePath, cacheLife, unstable_cacheTag } = await import("../../packages/next/dist/cache.js");
    let runs = 0;
    const cached = unstable_cache(async (id) => ({ id, runs: ++runs }), ["produto"], { revalidate: 30, tags: ["produtos"] });
    assert.deepEqual(await cached(7), { id: 7, runs: 1 });
    assert.deepEqual(await cached(7), { id: 7, runs: 1 });
    assert.deepEqual(await cached(8), { id: 8, runs: 2 });
    assert.deepEqual(calls[0], ["set", "next:produto:[7]", 30, ["produtos"]]);
    revalidateTag("produtos", "max");
    revalidatePath("/loja", "layout");
    assert.deepEqual(calls.slice(-2), [["revalidate", ["produtos"], []], ["revalidate", [], ["/loja"]]]);
    const native = await import("../../packages/server/src/cache.ts");
    assert.equal(cacheLife, native.cacheLife, "cacheLife é o nativo");
    assert.equal(unstable_cacheTag, native.cacheTag, "unstable_cacheTag é o cacheTag nativo");
  } finally {
    delete globalThis.__oxact_host;
  }
});
