// Fase 15: "use cache" (transform do plugin e chave do runtime) e o patch do
// react-dom para o PPR (ADR-0017).
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { transformUseCache } from "../../packages/vite/dist/use-cache.js";
import { patchPrerenderNonce, patchReactServer } from "../../packages/vite/dist/node-shims.js";
import { argsKey } from "../../packages/router/dist/cache-key.js";

test("função async do nível do módulo vira chamada ao runtime, com id estável", () => {
  const code = [
    'import { db } from "./db";',
    "export async function produtos(categoria, { limite = 10 } = {}) {",
    '  "use cache";',
    "  return db(categoria, limite);",
    "}",
    "export const total = async (x) => {",
    "  'use cache';",
    "  return x * 2;",
    "};",
  ].join("\n");
  const out = transformUseCache(code, "app/dados.ts");
  assert.match(out, /import \{ cacheFunction as __rr_cacheFunction \} from "@oxact\/server\/use-cache";/);
  assert.match(out, /export async function produtos\(\.\.\.__rr_args\) \{ return __rr_cacheFunction\("app\/dados\.ts#produtos@[0-9a-f]{10}", this, __rr_args, __rr_cached_produtos\); \}/);
  assert.match(out, /async function __rr_cached_produtos\(categoria, \{ limite = 10 \} = \{\}\) \{/);
  assert.match(out, /export const total = async function\(\.\.\.__rr_args\) \{ return __rr_cacheFunction\("app\/dados\.ts#total@[0-9a-f]{10}", undefined/);
  assert.ok(!/["']use cache["']/.test(out), "a diretiva sai");
  // O hash muda com o código: um deploy novo não lê o resultado do velho.
  const other = transformUseCache(code.replace("limite = 10", "limite = 20"), "app/dados.ts");
  assert.notEqual(out.match(/@([0-9a-f]{10})/)[1], other.match(/@([0-9a-f]{10})/)[1]);
});

test("componente vira cacheComponent; o módulo continua válido", async () => {
  const code = 'export function Produtos({ cat }) {\n  "use cache";\n  return cat;\n}\n';
  const out = transformUseCache(code, "app/p.tsx");
  assert.match(out, /import \{ cacheComponent as __rr_cacheComponent \} from "@oxact\/router";/);
  assert.match(out, /export function Produtos\(\.\.\.__rr_args\) \{ return __rr_cacheComponent\(/);
  assert.match(out, /function __rr_cached_Produtos\(\{ cat \}\)/);
  assert.throws(() => transformUseCache(code, "app/p.tsx", { rsc: true }), /modo RSC/);
});

test("erros de build: closure, topo do arquivo, função síncrona e leitura da requisição", () => {
  assert.throws(
    () => transformUseCache('export function A() { async function b() { "use cache"; return 1; } return b; }', "a.ts"),
    /nível do módulo/,
  );
  assert.throws(() => transformUseCache('"use cache";\nexport async function a() {}', "a.ts"), /topo do arquivo/);
  assert.throws(() => transformUseCache('export function soma(a) { "use cache"; return a; }', "a.ts"), /async/);
  assert.throws(
    () =>
      transformUseCache(
        'import { cookies } from "@oxact/server/headers";\nexport async function a() { "use cache"; return (await cookies()).get("x"); }',
        "a.ts",
      ),
    /cookies\(\) não pode ser lido aqui/,
  );
  assert.throws(
    () =>
      transformUseCache(
        'import { useSession as s } from "@oxact/client";\nexport function Ola() { "use cache"; return s(); }',
        "a.tsx",
      ),
    /useSession\(\) não pode ser lido aqui/,
  );
  assert.equal(transformUseCache("export const x = 'use cache';", "a.ts"), null, "texto, não diretiva");
});

test("chave: estável, sensível aos valores, e erro para o que não é JSON", () => {
  assert.equal(argsKey([{ b: 1, a: 2 }], "f"), argsKey([{ a: 2, b: 1 }], "f"));
  assert.notEqual(argsKey(["1"], "f"), argsKey([1], "f"));
  assert.notEqual(argsKey([undefined], "f"), argsKey([null], "f"));
  assert.equal(argsKey([new Date(0)], "f"), '[{"$d":"1970-01-01T00:00:00.000Z"}]');
  assert.throws(() => argsKey([() => 1], "f"), /não é serializável \(function\)/);
  assert.throws(() => argsKey([new Map()], "f"), /não é serializável \(Map\)/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => argsKey([circular], "f"), /circular/);
  assert.throws(() => argsKey(["x".repeat(5000)], "f"), /grandes demais/);
});

test("patch do PPR: o prerender do react-dom instalado recebe o nonce", () => {
  const require = createRequire(import.meta.url);
  const dir = require.resolve("react-dom/package.json").replace(/package\.json$/, "");
  for (const build of ["production", "development"]) {
    const code = readFileSync(`${dir}cjs/react-dom-server.bun.${build}.js`, "utf8");
    const patched = patchPrerenderNonce(code);
    assert.equal(patched.length, code.length + "options ? options.nonce : void 0".length - "void 0".length, build);
    assert.ok(patchReactServer(code).includes('Symbol.for("oxact.prerender")'));
  }
  assert.throws(
    () => patchPrerenderNonce("exports.prerender = function () {}; createRenderState(outro, void 0,"),
    /mudou de forma/,
  );
});
