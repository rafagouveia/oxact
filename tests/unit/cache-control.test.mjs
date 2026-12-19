// Cache-Control das páginas ISR (RFC 5861: stale-while-revalidate=<segundos>).
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheControl } from "../../packages/server/dist/cache-control.js";

test("stale-while-revalidate sai com o valor em segundos", () => {
  // O Rust serve a versão velha por até 10× o revalidate (mínimo de 60 s).
  assert.equal(cacheControl(60), "public, max-age=0, s-maxage=60, stale-while-revalidate=540");
  assert.equal(cacheControl(5), "public, max-age=0, s-maxage=5, stale-while-revalidate=55");
  assert.equal(cacheControl(0), "public, max-age=0, s-maxage=0, stale-while-revalidate=60");
  for (const value of [0, 1, 30, 3600]) {
    assert.match(cacheControl(value), /stale-while-revalidate=\d+$/);
  }
});
