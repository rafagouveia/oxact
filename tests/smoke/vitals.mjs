// useReportWebVitals (examples/hello, /envios): LCP, INP, CLS, FCP e TTFB
// medidos no navegador e enviados com sendBeacon para /api/vitals.
// Os beacons são conferidos no próprio navegador (sendBeacon interceptado) e
// no servidor (o endpoint recebe pelo menos um da visita).
// Uso: node tests/smoke/vitals.mjs <chrome-headless> <url-base>
import { launch, sleep, waitFor } from "./cdp.mjs";

const [chrome, base] = process.argv.slice(2);
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

const page = await launch(chrome);
try {
  // Antes de qualquer script da página: guarda cada beacon (e ainda envia).
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const original = navigator.sendBeacon.bind(navigator);
      window.__beacons = [];
      navigator.sendBeacon = (url, body) => {
        if (String(url).includes("/api/vitals")) window.__beacons.push(JSON.parse(body));
        return original(url, body);
      };
    })()`,
  });
  await page.navigate(`${base}/envios`);
  const hydrated = await waitFor(
    () => page.evaluate(`Object.keys(document.querySelector("#recado") ?? {}).some((k) => k.startsWith("__reactProps"))`),
    { timeout: 15000, interval: 50 },
  );
  check(hydrated, "a página não hidratou");
  await sleep(300);
  // Uma interação de verdade (fecha o LCP e mede o INP).
  const box = await page.evaluate(
    `(() => { const r = document.querySelector("#titulo").getBoundingClientRect(); return [r.x + 5, r.y + 5]; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", { type, x: box[0], y: box[1], button: "left", clickCount: 1 });
  }
  await sleep(300);
  // A página "fica oculta": CLS e INP saem nesse momento.
  await page.evaluate(`(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  })()`);
  const names = ["TTFB", "FCP", "LCP", "CLS", "INP"];
  const metrics = await waitFor(async () => {
    const list = (await page.evaluate("window.__beacons")) ?? [];
    return names.every((n) => list.some((m) => m.name === n)) ? list : undefined;
  }, { timeout: 8000, interval: 100 });
  const sent = metrics ?? (await page.evaluate("window.__beacons")) ?? [];
  check(Boolean(metrics), `beacons enviados: ${JSON.stringify(sent)}`);
  for (const metric of sent) {
    check(typeof metric.value === "number" && metric.value >= 0, `valor de ${metric.name}: ${metric.value}`);
    check(["good", "needs-improvement", "poor"].includes(metric.rating), `rating de ${metric.name}`);
    check(metric.pathname === "/envios" && metric.id === sent[0].id, `pathname/id de ${metric.name}`);
  }
  check(new Set(sent.map((m) => m.name)).size === sent.length, "métrica repetida");
  // O endpoint do app recebeu (o exemplo guarda no cache do Rust).
  const id = sent[0]?.id;
  const stored = await waitFor(async () => {
    const list = await (await fetch(`${base}/api/vitals`)).json();
    return list.some((m) => m.id === id);
  }, { timeout: 5000, interval: 100 });
  check(Boolean(stored), "o endpoint /api/vitals não recebeu os beacons");
  if (metrics) console.log(`  ${metrics.map((m) => `${m.name} ${m.value}`).join(" · ")}`);
} catch (error) {
  failures.push(String(error?.stack ?? error));
} finally {
  page.close();
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: useReportWebVitals (LCP, INP, CLS, FCP, TTFB via sendBeacon)");
