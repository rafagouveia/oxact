// Shims do Node e patch do renderizador do React (ADR-0011).
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { NODE_SHIM_PREFIX, nodeShimSource, patchReactServer } from "../../packages/vite/dist/node-shims.js";

async function loadShim(name) {
  const dir = mkdtempSync(join(tmpdir(), "rr-shim-"));
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, nodeShimSource(NODE_SHIM_PREFIX + name));
  return import(pathToFileURL(file).href);
}

const SAMPLES = [
  "",
  "<div class=\"x\">",
  "Olá, ação & coração",
  "emoji 😀 e mais 🎉",
  "ü".repeat(100),
  "a\uD800b", // surrogate alto sozinho
  "\uDC00fim", // surrogate baixo sozinho
  "fim\uD83D", // surrogate alto no fim
  "x".repeat(300), // passa para o encoder nativo
];

test("patch troca Buffer.byteLength e o setTimeout de 0 ms do arquivo do React", () => {
  const code = '"use strict";\nvar n = Buffer.byteLength(chunk, "utf8");';
  const patched = patchReactServer(code);
  assert.ok(patched.startsWith('"use strict";'));
  assert.ok(!patched.includes("Buffer."));
  const byteLength = new Function(`${patched.slice(patched.indexOf("function __oxact_byteLength"))}\nreturn __oxact_byteLength;`)();
  for (const text of SAMPLES) assert.equal(byteLength(text), text.length, JSON.stringify(text));
  // setTimeout(fn, 0) vira o immediate da ponte; com atraso, segue o timer global.
  const calls = [];
  const scope = new Function(
    "globalThis",
    `${patched.slice(patched.indexOf("function __oxact_byteLength"))}\nreturn setTimeout;`,
  )({
    setTimeout: (_fn, delay) => calls.push(`timer:${delay}`),
    __oxact_host: { setImmediate: () => calls.push("immediate") },
  });
  scope(() => {}, 0);
  scope(() => {}, 50);
  assert.deepEqual(calls, ["immediate", "timer:50"]);
});

test("shims carregam sem APIs do Node", async () => {
  const util = await loadShim("util");
  assert.equal(util.TextEncoder, globalThis.TextEncoder);
  assert.deepEqual((await loadShim("crypto")).default, {});
  const { Readable } = await loadShim("stream");
  assert.throws(() => new Readable(), /stream.Readable/);
});

test("patch falha cedo se o React usar uma API do Node não coberta", () => {
  assert.throws(() => patchReactServer("var x = Buffer.from('a');"), /Buffer/);
  assert.throws(() => patchReactServer("var x = process.nextTick;"), /process\./);
  // process.env.NODE_ENV é substituído no build: pode.
  assert.doesNotThrow(() => patchReactServer('"production" !== process.env.NODE_ENV;'));
});

test("import de módulo do Node não coberto falha no build", async () => {
  const { nodeShimHooks } = await import("../../packages/vite/dist/node-shims.js");
  assert.throws(() => nodeShimHooks.resolveId("fs", "/x/node_modules/react-dom/cjs/a.js"), /"fs"/);
  assert.equal(nodeShimHooks.resolveId("fs", "/x/src/app.ts"), undefined);
  assert.match(nodeShimHooks.resolveId("node:util", "/x/node_modules/react-dom/cjs/a.js"), /node-shim:util$/);
});
