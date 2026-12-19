// Mede uma página pelo CDP: bytes recebidos por tipo e LCP, com a rede
// limitada (padrão: 10 Mbit/s, 40 ms de RTT) e cache vazio.
// Uso: node benchmarks/assets/medir.mjs <chrome> <url> [rodadas]
import { launch, sleep } from "../../tests/smoke/cdp.mjs";

const [chrome, url, rounds = "5"] = process.argv.slice(2);
const results = [];
for (let i = 0; i < Number(rounds); i++) {
  const page = await launch(chrome);
  try {
    await page.send("Network.enable");
    await page.send("Network.setCacheDisabled", { cacheDisabled: true });
    await page.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 40,
      downloadThroughput: (10 * 1024 * 1024) / 8,
      uploadThroughput: (5 * 1024 * 1024) / 8,
    });
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.navigate(url);
    for (let t = 0; t < 300; t++) {
      if (await page.evaluate("document.readyState === 'complete'")) break;
      await sleep(50);
    }
    await sleep(1500);
    const data = await page.evaluate(`new Promise((resolve) => {
      let lcp = null;
      new PerformanceObserver((list) => { const e = list.getEntries().at(-1); lcp = { time: e.startTime, url: e.url }; })
        .observe({ type: "largest-contentful-paint", buffered: true });
      setTimeout(() => {
        const bytes = { html: 0, js: 0, css: 0, img: 0, font: 0, outros: 0 };
        const nav = performance.getEntriesByType("navigation")[0];
        bytes.html = nav.transferSize;
        for (const e of performance.getEntriesByType("resource")) {
          const kind = e.initiatorType === "img" || /\\.(png|jpe?g|webp|avif|gif)(\\?|$)|\\/_oxact\\/image/.test(e.name) ? "img"
            : /\\.css(\\?|$)/.test(e.name) ? "css" : /\\.m?js(\\?|$)/.test(e.name) ? "js"
            : /\\.woff2?(\\?|$)/.test(e.name) ? "font" : "outros";
          bytes[kind] += e.transferSize;
        }
        resolve({ lcp, bytes, load: nav.loadEventEnd });
      }, 300);
    })`);
    results.push(data);
  } finally {
    page.close();
  }
}
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const kb = (b) => (b / 1024).toFixed(1);
const keys = Object.keys(results[0].bytes);
console.log(`${url} (${rounds} rodadas, 10 Mbit/s, 40 ms, 1280×800)`);
console.log(`  LCP mediano: ${median(results.map((r) => r.lcp?.time ?? Number.NaN)).toFixed(0)} ms  (${results[0].lcp?.url?.slice(0, 70) || "texto"})`);
console.log(`  load mediano: ${median(results.map((r) => r.load)).toFixed(0)} ms`);
console.log(`  bytes (KB): ${keys.map((k) => `${k} ${kb(median(results.map((r) => r.bytes[k])))}`).join(" · ")}`);
