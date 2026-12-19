// Run after node site/gerar.mjs. No browser or external service is needed.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const json = path => JSON.parse(read(path));
const results = json("src/interactive.json");
const routes = [];
for (const lang of ["pt", "en"]) {
  const prefix = lang === "pt" ? "" : "en/";
  const home = read(prefix + "index.html");
  const docs = read(prefix + "docs/benchmarks.html");
  const menu = json("src/docs/" + prefix + "menu.json");
  const pages = menu.flatMap(g => g.paginas.map(([slug]) => slug));
  assert.equal(new Set(pages).size, pages.length);
  routes.push(pages);
  for (const slug of pages) {
    const page = read(prefix + "docs/" + slug + ".html");
    assert.ok(page.includes('class="marca oxact"'), slug);
    assert.doesNotMatch(read("src/docs/" + prefix + slug + ".md"), /"(dev|start|build[^"]*)": "[^"\n]*npm (?:run|start)/);
    assert.doesNotMatch(page, /localid|\$CLI/i, slug);
  }
  const tables = html => [...html.matchAll(/<div class="tabela medidas"[\s\S]*?<\/table>/g)].map(m => m[0]);
  assert.equal(tables(home).length, 2);
  assert.deepEqual(tables(home), tables(docs));
  assert.equal(results.SSR[0][0], "Oxact");
  assert.ok(home.includes(results.SSR[0][4].toLocaleString(lang === "en" ? "en-US" : "pt-BR")));
  const basename = `assets/video/oxact-film-${lang}`;
  for (const ext of [".mp4", "-capa.jpg", ".vtt"]) {
    assert.ok(home.includes(basename + ext));
    assert.ok(statSync(new URL("../" + basename + ext, import.meta.url)).size > 0);
  }
  const vtt = read(basename + ".vtt");
  assert.doesNotMatch(home + vtt, /localid|capítulos|chapters|capitulos/i);
  assert.ok(vtt.startsWith("WEBVTT\n"));
  const cues = [...vtt.matchAll(/^\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}\n[^\n]+/gm)];
  assert.ok(cues.length > 0);
  console.log(lang, pages.length, "pages, 1 film,", cues.length, "captions");
}
assert.deepEqual(routes[0], routes[1]);
