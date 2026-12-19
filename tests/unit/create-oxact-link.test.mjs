import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("create --link acompanha o Vite do clone sem alterar o app normal", (t) => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const create = join(root, "packages/create-oxact/bin/create.js");
  const dir = mkdtempSync(join(tmpdir(), "oxact-create-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = (app, file) => JSON.parse(readFileSync(join(dir, app, file), "utf8"));
  for (const [app, flags] of [["linked", ["--link", root, "--pm", "pnpm"]], ["normal", []]]) {
    execFileSync(process.execPath, [create, join(dir, app), ...flags]);
  }

  const normal = read("normal", "package.json");
  const linked = read("linked", "package.json");
  assert.equal(read("normal", "tsconfig.json").compilerOptions.allowImportingTsExtensions, undefined);
  assert.equal(read("linked", "tsconfig.json").compilerOptions.allowImportingTsExtensions, true);
  assert.equal(normal.devDependencies.terser, undefined);
  assert.match(linked.devDependencies["@oxact/vite"], /^link:/);
  const fromVite = createRequire(createRequire(join(root, "package.json")).resolve("vite/package.json"));
  for (const name of ["vite", "@types/node", "terser"]) {
    assert.equal(linked.devDependencies[name], fromVite(`${name}/package.json`).version);
  }
});
