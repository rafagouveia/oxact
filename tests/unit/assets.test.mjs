// Fase 12: fontes, detecção de página sem JS, srcset do <Image>, carregador
// do <Script> e leitura de dimensões. Sem rede: a fonte é a de teste do repo.
// Uso: node scripts/build-packages.mjs && node --test tests/unit/*.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fallbackOverrides, fontMetrics, SYSTEM_FALLBACKS } from "../../packages/vite/dist/assets/font-metrics.js";
import { generateFont, transformFonts } from "../../packages/vite/dist/assets/fonts.js";
import { interactivitySignal, routeNeedsJs } from "../../packages/vite/dist/assets/hydration.js";
import { headerDimensions } from "../../packages/vite/dist/assets/image-meta.js";
import { resolveAssetOptions } from "../../packages/vite/dist/assets/options.js";
import { getImageProps, Image, imageWidths } from "../../packages/router/dist/image.js";
import { createRenderAssets, RenderAssetsContext } from "../../packages/router/dist/render-context.js";
import { Script, scriptLoaderSource } from "../../packages/router/dist/script.js";

const FONTS = resolve("examples/hello/app/_fonts");
const tmp = () => mkdtempSync(join(tmpdir(), "rr-assets-"));

test("métricas da fonte iguais em TTF e WOFF2", () => {
  const ttf = fontMetrics(readFileSync(join(FONTS, "rr-teste.ttf")));
  const woff2 = fontMetrics(readFileSync(join(FONTS, "rr-teste.woff2")));
  assert.deepEqual(woff2, ttf);
  // scripts/gen-test-font.py: unitsPerEm 1000, ascender 900, descender -250, lineGap 50.
  assert.equal(ttf.unitsPerEm, 1000);
  assert.equal(ttf.ascent, 900);
  assert.equal(ttf.descent, -250);
  assert.equal(ttf.lineGap, 50);
  assert.ok(ttf.xWidthAvg > 300 && ttf.xWidthAvg < 700, `${ttf.xWidthAvg}`);
});

test("fallback ajustada: size-adjust e overrides pela fórmula do Next", () => {
  const font = { unitsPerEm: 1000, ascent: 900, descent: -250, lineGap: 50, xWidthAvg: 500 };
  const arial = SYSTEM_FALLBACKS.Arial;
  const o = fallbackOverrides(font, arial);
  const size = 0.5 / (arial.xWidthAvg / arial.unitsPerEm);
  assert.equal(o.sizeAdjust, `${(size * 100).toFixed(2)}%`);
  assert.equal(o.ascentOverride, `${((900 / (1000 * size)) * 100).toFixed(2)}%`);
  assert.equal(o.descentOverride, `${((250 / (1000 * size)) * 100).toFixed(2)}%`);
  assert.equal(o.lineGapOverride, `${((50 / (1000 * size)) * 100).toFixed(2)}%`);
});

test("localFont gera @font-face, swap, fallback, classe e variável", async () => {
  const dir = tmp();
  const importer = join(FONTS, "../page.tsx");
  const { cssFile, result } = await generateFont(
    "localFont",
    [{ src: "./_fonts/rr-teste.woff2", family: "RR Teste", variable: "--font-x", fallback: ["system-ui"] }],
    importer,
    dir,
  );
  const css = readFileSync(cssFile, "utf8");
  assert.match(css, /font-display: swap;/);
  assert.match(css, /src: url\("\.\/rrfont-rr-teste-[0-9a-f]{8}\.woff2"\) format\("woff2"\);/);
  assert.match(css, /src: local\("Arial"\);\n {2}ascent-override: [\d.]+%;\n {2}descent-override: [\d.]+%;\n {2}line-gap-override: [\d.]+%;\n {2}size-adjust: [\d.]+%;/);
  assert.match(css, new RegExp(`\\.${result.className} \\{\\n {2}font-family: '__RR_Teste_\\w+', '__RR_Teste_Fallback_\\w+', system-ui;`));
  assert.match(css, new RegExp(`\\.${result.variable} \\{\\n {2}--font-x: `));
  assert.equal(result.style.fontWeight, 400);
  // Determinístico: mesma chamada, mesmas classes (cliente e servidor batem).
  const again = await generateFont("localFont", [{ src: "./_fonts/rr-teste.woff2", family: "RR Teste", variable: "--font-x", fallback: ["system-ui"] }], importer, dir);
  assert.deepEqual(again.result, result);
});

test("transformFonts troca a chamada por objeto e remove o import do runtime", async () => {
  const dir = tmp();
  const file = join(FONTS, "../fontes.js");
  const code = [
    'import { localFont } from "@oxact/client/font";',
    'export const f = localFont({ src: "./_fonts/rr-teste.ttf", preload: false });',
  ].join("\n");
  const out = await transformFonts(code, file, dir);
  assert.ok(out);
  assert.doesNotMatch(out, /@oxact\/client\/font/);
  assert.match(out, /^import ".*font-rr-teste-[0-9a-f]+\.css";/);
  assert.match(out, /export const f = \{"className":"__className_/);
  // preload: false usa o prefixo sem preload.
  const css = readFileSync(/import "(.*?)"/.exec(out)[1], "utf8");
  assert.match(css, /rrfontx-rr-teste-/);
  await assert.rejects(
    transformFonts('import { localFont } from "@oxact/client/font";\nlocalFont({ src: nome });', file, dir),
    /literais/,
  );
});

test("googleFont sem rede e sem cache: erro sugere localFont", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("getaddrinfo ENOTFOUND fonts.googleapis.com");
  };
  try {
    await assert.rejects(generateFont("googleFont", ["Inter", { weights: [400] }], join(tmp(), "x.js"), tmp()), /localFont/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("googleFont: só os subsets pedidos, arquivos locais com hash", async () => {
  const dir = tmp();
  const css = `/* cyrillic */\n@font-face {\n  font-family: 'Inter';\n  font-style: normal;\n  font-weight: 400;\n  src: url(https://fonts.gstatic.com/s/inter/cyr.woff2) format('woff2');\n  unicode-range: U+0400-045F;\n}\n/* latin */\n@font-face {\n  font-family: 'Inter';\n  font-style: normal;\n  font-weight: 400;\n  src: url(https://fonts.gstatic.com/s/inter/latin.woff2) format('woff2');\n  unicode-range: U+0000-00FF;\n}\n`;
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const body = String(url).includes("googleapis") ? css : readFileSync(join(FONTS, "rr-teste.woff2"));
    return new Response(body, { status: 200 });
  };
  try {
    const { cssFile, result } = await generateFont("googleFont", ["Inter", { weights: [400], subsets: ["latin"] }], join(dir, "x.js"), dir);
    const out = readFileSync(cssFile, "utf8");
    assert.match(out, /unicode-range: U\+0000-00FF;/);
    assert.doesNotMatch(out, /U\+0400/);
    assert.match(out, /url\("\.\/rrfont-inter-latin-400-normal-[0-9a-f]{8}\.woff2"\)/);
    assert.ok(asked[0].startsWith("https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap"), asked[0]);
    assert.equal(asked.filter((u) => u.includes("cyr")).length, 0, "subset não pedido não é baixado");
    assert.match(result.style.fontFamily, /__Inter_Fallback_/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("detecção de interação: sinais e grafo da rota", () => {
  assert.equal(interactivitySignal('import { jsx } from "react/jsx-runtime"; export default () => jsx("p", { children: "oi" });'), null);
  assert.equal(interactivitySignal("const [a, b] = useState(0);"), "useState");
  assert.equal(interactivitySignal('jsx("button", { onClick: () => go() })'), "handler de evento");
  assert.equal(interactivitySignal('"use client";\nexport const x = 1;'), '"use client"');
  assert.equal(interactivitySignal("class A extends React.Component {}"), "componente de classe");
  assert.equal(interactivitySignal("window.scrollTo(0, 0)"), "API do navegador");
  assert.equal(interactivitySignal('import { createServerReference } from "@oxact/client/actions";'), "server action");

  const graph = {
    "/app/page.tsx": ["/app/_c/card.tsx", "/node_modules/react/index.js"],
    "/app/_c/card.tsx": ["/pk/router/link.tsx"],
    "/app/outra.tsx": ["/app/_c/botao.tsx"],
    "/app/_c/botao.tsx": [],
    "/pk/router/link.tsx": [],
  };
  const signals = new Map([
    ["/app/page.tsx", null],
    ["/app/_c/card.tsx", null],
    ["/app/outra.tsx", null],
    ["/app/_c/botao.tsx", "useState"],
    ["/pk/router/link.tsx", "handler de evento"],
  ]);
  const info = (id) => (graph[id] ? { importedIds: graph[id], dynamicallyImportedIds: [] } : null);
  // O Link do framework tem onClick, mas sem JS vira um <a>: não conta.
  assert.equal(routeNeedsJs(["/app/page.tsx"], info, signals, ["/pk/router/"], (id) => id), null);
  assert.equal(routeNeedsJs(["/app/outra.tsx"], info, signals, ["/pk/router/"], (id) => id), "useState em /app/_c/botao.tsx");
  // Módulo de código que não passou pela análise: na dúvida, hidrata.
  const partial = new Map([["/app/page.tsx", null]]);
  assert.match(routeNeedsJs(["/app/page.tsx"], info, partial, ["/pk/router/"], (id) => id), /não analisado/);
});

test("caminhos do Windows encontram sinais no grafo do Vite", () => {
  const signals = new Map([["C:/app/layout.tsx", null], ["C:/app/button.tsx", "useState"]]);
  const entry = [String.raw`C:\app\layout.tsx`];
  const graph = (id) => id === "C:/app/layout.tsx"
    ? { importedIds: ["C:/app/button.tsx"], dynamicallyImportedIds: [] }
    : null;
  assert.equal(routeNeedsJs(entry, () => null, signals, [], String), null);
  assert.equal(routeNeedsJs(entry, graph, signals, [], String), "useState em C:/app/button.tsx");
  assert.match(routeNeedsJs(entry, graph, new Map(), [], String), /não analisado/);
});

test("srcset do <Image>: densidade com largura fixa, larguras com sizes", () => {
  const config = { sizes: [32, 64, 640, 750, 1080, 1920] };
  assert.deepEqual(imageWidths(config, 400, undefined), { widths: [640, 1080], kind: "x" });
  assert.deepEqual(imageWidths(config, 60, undefined), { widths: [64, 640], kind: "x" });
  assert.deepEqual(imageWidths(config, undefined, "50vw"), { widths: [640, 750, 1080, 1920], kind: "w" });
  assert.deepEqual(imageWidths(config, undefined, "(max-width: 600px) 100vw, 33vw").widths, [640, 750, 1080, 1920]);
  assert.deepEqual(imageWidths(config, undefined, "10vw").widths, [64, 640, 750, 1080, 1920]);
});

test("getImageProps: lazy, priority, blur, fill, SVG sem otimizador", () => {
  const foto = { src: "/assets/f-abc.jpg", width: 1200, height: 800, blurDataURL: "data:image/png;base64,AAAA", blurWidth: 8, blurHeight: 5 };
  const lazy = getImageProps({ src: foto, alt: "a" }).props;
  assert.equal(lazy.loading, "lazy");
  assert.equal(lazy.decoding, "async");
  assert.equal(lazy.width, 1200);
  assert.equal(lazy.height, 800);
  assert.match(lazy.src, /^\/_oxact\/image\?url=%2Fassets%2Ff-abc\.jpg&w=\d+&q=75$/);
  // Largura original 1200: nada acima de 1200 no srcset.
  assert.ok(!/w=(1920|2048|3840)/.test(lazy.srcSet), lazy.srcSet);
  const priority = getImageProps({ src: foto, alt: "a", priority: true, placeholder: "blur" });
  assert.equal(priority.props.loading, "eager");
  assert.equal(priority.props.fetchPriority, "high");
  assert.ok(priority.preload);
  assert.match(priority.props.style.backgroundImage, /^url\("data:image\/svg\+xml/);
  const half = getImageProps({ src: foto, alt: "a", width: 600 }).props;
  assert.equal(half.height, 400, "altura pela proporção");
  const fill = getImageProps({ src: "/x.png", alt: "a", fill: true }).props;
  assert.equal(fill.width, undefined);
  assert.equal(fill.style.position, "absolute");
  assert.equal(fill.style.objectFit, "cover");
  assert.equal(fill.sizes, "100vw");
  const svg = getImageProps({ src: "/logo.svg", alt: "a", width: 10, height: 10 }).props;
  assert.equal(svg.src, "/logo.svg");
  assert.equal(svg.srcSet, undefined);
  assert.throws(() => getImageProps({ src: "/x.png", alt: "a" }), /width e height/);
});

test("<Image priority> no servidor registra o preload para o header Link", () => {
  const render = createRenderAssets("n0nce");
  const html = renderToStaticMarkup(
    createElement(RenderAssetsContext.Provider, { value: render }, createElement(Image, { src: "/a.png", alt: "a", width: 100, height: 50, priority: true })),
  );
  assert.match(html, /fetchPriority="high"/);
  assert.equal(render.preloads.length, 1);
  assert.match(render.preloads[0].imageSrcSet, /w=128&q=75 1x, .*w=256&q=75 2x/);
});

test("<Script>: nada na árvore, um registro por src", () => {
  const render = createRenderAssets();
  const scripts = [
    createElement(Script, { key: 1, src: "/a.js" }),
    createElement(Script, { key: 2, src: "/a.js", strategy: "lazyOnload" }),
    createElement(Script, { key: 3, src: "/b.js", strategy: "beforeInteractive" }),
  ];
  const html = renderToStaticMarkup(createElement(RenderAssetsContext.Provider, { value: render }, scripts));
  assert.equal(html, "");
  assert.deepEqual(
    render.scriptEntries.map((e) => [e.src, e.strategy]),
    [
      ["/a.js", "afterInteractive"],
      ["/b.js", "beforeInteractive"],
    ],
  );
});

test("carregador de página sem JS: afterInteractive no DOMContentLoaded, lazyOnload depois do load", () => {
  const source = scriptLoaderSource([
    { src: "/a.js", strategy: "afterInteractive" },
    { src: "/b.js", strategy: "lazyOnload" },
    { src: "/c.js", strategy: "beforeInteractive" },
  ]);
  const appended = [];
  const listeners = {};
  const document = {
    readyState: "loading",
    currentScript: { nonce: "abc" },
    head: { appendChild: (el) => appended.push(el) },
    createElement: () => ({}),
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  const window = { addEventListener: (type, fn) => (listeners[`w:${type}`] = fn), requestIdleCallback: (fn) => fn() };
  vm.runInNewContext(source, { window, document, setTimeout });
  assert.equal(appended.length, 0, "nada antes do DOMContentLoaded");
  listeners.DOMContentLoaded();
  assert.deepEqual(appended.map((e) => [e.src, e.nonce]), [["/a.js", "abc"]]);
  listeners["w:load"]();
  assert.deepEqual(appended.map((e) => e.src), ["/a.js", "/b.js"], "beforeInteractive não passa pelo carregador");
  assert.ok(window.__rrScripts["/a.js"] && window.__rrScripts["/b.js"]);
});

test("dimensões pelo cabeçalho", () => {
  const dir = tmp();
  const png = join(dir, "a.png");
  // PNG mínimo: assinatura + IHDR de 300 × 200.
  const ihdr = Buffer.alloc(25);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(ihdr);
  ihdr.writeUInt32BE(13, 8);
  ihdr.write("IHDR", 12);
  ihdr.writeUInt32BE(300, 16);
  ihdr.writeUInt32BE(200, 20);
  writeFileSync(png, ihdr);
  assert.deepEqual(headerDimensions(readFileSync(png)), { format: "png", width: 300, height: 200 });
  const gif = Buffer.from("GIF89a\x40\x01\xc8\x00\x00\x00\x00", "latin1");
  assert.deepEqual(headerDimensions(gif), { format: "gif", width: 320, height: 200 });
  assert.equal(headerDimensions(Buffer.from("<svg/>")), null);
});

test("opções: padrões e teto do CSS inline", () => {
  const options = resolveAssetOptions();
  assert.equal(options.inlineCss, 14 * 1024);
  assert.deepEqual(options.images.formats, ["avif", "webp"]);
  assert.equal(options.autoHydrate, true);
  assert.equal(resolveAssetOptions({ inlineCss: false }).inlineCss, 0);
  assert.deepEqual(resolveAssetOptions({ images: { sizes: [640, 0, 320, 320] } }).images.sizes, [320, 640]);
});

test("CSS inline com teto: abaixo vai em <style>, acima em <link>", async () => {
  const { planRoute, linkHeader, routeHydrates, injectIntoHead, speculationRules } = await import("../../packages/server/dist/asset-plan.js");
  const assets = {
    inlineCss: 1000,
    speculation: "prefetch",
    routes: { "app/a/page.tsx": { hydrate: false, reason: null } },
    css: {
      "/assets/a.css": { brotli: 400, fonts: ["/assets/rrfont-x.woff2"] },
      "/assets/b.css": { brotli: 500, fonts: [] },
      "/assets/grande.css": { brotli: 5000, fonts: [] },
    },
    inline: { "/assets/a.css": ".a{}", "/assets/b.css": ".b{}" },
  };
  const small = planRoute(assets, ["/assets/a.css", "/assets/b.css"]);
  assert.deepEqual(small.linkCss, [], "900 B cabem no teto de 1000");
  assert.equal(small.inlineStyles.length, 2);
  assert.equal(renderToStaticMarkup(createElement("div", null, small.inlineStyles)).includes(".a{}"), true);
  assert.deepEqual(small.fonts, ["/assets/rrfont-x.woff2"]);
  assert.doesNotMatch(small.link, /as=style/, "CSS inline não vai no header Link");
  // Passou do teto: tudo em <link>, nada inline (nunca os dois).
  const big = planRoute(assets, ["/assets/a.css", "/assets/grande.css"]);
  assert.deepEqual(big.linkCss, ["/assets/a.css", "/assets/grande.css"]);
  assert.equal(big.inlineStyles, null);
  assert.match(big.link, /<\/assets\/a\.css>; rel=preload; as=style/);
  assert.equal(planRoute({ ...assets, inlineCss: 0 }, ["/assets/a.css"]).inlineStyles, null, "inlineCss: false");
  const header = linkHeader(big, [{ href: "/_oxact/image?url=a", as: "image", imageSrcSet: "x 1x, y 2x", imageSizes: "100vw" }]);
  assert.match(header, /as=font; type="font\/woff2"; crossorigin/);
  assert.match(header, /as=image; fetchpriority=high; imagesrcset="x 1x, y 2x"; imagesizes="100vw"/);
  // hydrate explícito vence a detecção.
  assert.equal(routeHydrates(assets, "app/a/page.tsx", undefined), false);
  assert.equal(routeHydrates(assets, "app/a/page.tsx", true), true);
  assert.equal(routeHydrates(assets, "app/outra/page.tsx", undefined), true, "sem dado: hidrata");
  assert.equal(routeHydrates(null, "app/a/page.tsx", undefined), true);
  // Injeção antes do </head>, uma vez só.
  const sent = [];
  const host = Object.freeze({ chunk: (_id, data) => (sent.push(data), true) });
  const wrapped = injectIntoHead(host, "<x>");
  wrapped.chunk(1, "<head></head><body>");
  wrapped.chunk(1, "</head>");
  assert.deepEqual(sent, ["<head><x></head><body>", "</head>"]);
  const rules = JSON.parse(speculationRules("prerender"));
  assert.equal(rules.prerender[0].eagerness, "moderate");
});

test("oxact.config.ts e oxact({...}) convergem: plugin vence campo a campo, env vence os dois", () => {
  const file = {
    images: { formats: ["image/webp"], deviceSizes: [640, 1080], imageSizes: [64], qualities: [60, 80], remotePatterns: [{ hostname: "cdn.a.com" }] },
    inlineCss: 4096,
    autoHydrate: false,
    budgets: { js: 50_000, css: 9_000 },
  };
  const fromFile = resolveAssetOptions({}, file);
  assert.deepEqual(fromFile.images.formats, ["webp"], "image/webp vira webp");
  assert.deepEqual(fromFile.images.sizes, [64, 640, 1080], "deviceSizes e imageSizes somam");
  assert.equal(fromFile.inlineCss, 4096);
  assert.equal(fromFile.autoHydrate, false);
  const merged = resolveAssetOptions({ images: { qualities: [75] }, budgets: { js: 70_000 }, inlineCss: false }, file);
  assert.deepEqual(merged.images.qualities, [75], "plugin vence dentro de images");
  assert.deepEqual(merged.images.formats, ["webp"], "o resto de images vem da config");
  assert.equal(merged.images.remotePatterns[0].hostname, "cdn.a.com");
  assert.equal(merged.budgets.js, 70_000);
  assert.equal(merged.budgets.css, 9_000, "budgets também campo a campo");
  assert.equal(merged.inlineCss, 0);
  process.env.OXACT_AUTO_HYDRATE = "0";
  try {
    assert.equal(resolveAssetOptions({ autoHydrate: true }, { autoHydrate: true }).autoHydrate, false, "env vence");
  } finally {
    delete process.env.OXACT_AUTO_HYDRATE;
  }
});
