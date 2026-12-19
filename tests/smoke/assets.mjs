// Fase 12: imagens, fontes, <Script>, CSS inline sem duplicar, página sem JS
// e Speculation Rules (examples/hello, rota /midia).
// Uso: node tests/smoke/assets.mjs <chrome-headless> <url-base> [prod|dev]
import { launch, sleep, waitFor } from "./cdp.mjs";

const [chrome, base, mode = "prod"] = process.argv.slice(2);
const prod = mode === "prod";
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

// --- HTML do servidor ---------------------------------------------------------
const midia = await fetch(`${base}/midia`);
const midiaHtml = await midia.text();
const home = await fetch(`${base}/`);
const homeHtml = await home.text();
check(midia.status === 200, `/midia respondeu ${midia.status}`);
check(/<img[^>]+id="hero"[^>]+fetchPriority="high"/.test(midiaHtml), "hero sem fetchpriority=high");
check(/<img[^>]+id="hero"[^>]+loading="eager"/.test(midiaHtml), "hero priority com lazy");
check(/<img[^>]+id="mar"[^>]+loading="lazy"/.test(midiaHtml), "imagem comum sem loading=lazy");
check(/<img[^>]+id="mar"[^>]+width="400" height="250"/.test(midiaHtml), "imagem sem width/height");
check(/srcSet="\/_oxact\/image\?url=/.test(midiaHtml), "srcset não aponta para o otimizador");
check(/id="hero"[^>]+background-image:url\(&quot;data:image\/svg\+xml/.test(midiaHtml), "placeholder blur ausente");
check(/<link rel="preload" as="image" fetchPriority="high" imageSrcSet=/.test(midiaHtml), "preload da imagem priority ausente");
check(/class="__className_[0-9a-f]+"/.test(midiaHtml), "classe da fonte ausente");
check(/<title>Mídia · oxact<\/title>/.test(midiaHtml), "generateMetadata de /midia não aplicado");
check(midia.headers.get("x-proxy") === "1", "/midia não passou pelo proxy.ts");
if (prod) {
  // CSP com nonce (Fase 10): todo <script> da página leva o nonce da resposta.
  const csp = midia.headers.get("content-security-policy") ?? "";
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  check(Boolean(nonce), `sem CSP com nonce em /midia: ${csp}`);
  const scripts = midiaHtml.match(/<script\b[^>]*>/g) ?? [];
  const sem = scripts.filter((tag) => !tag.includes(`nonce="${nonce}"`));
  check(scripts.length >= 3 && sem.length === 0, `scripts sem nonce em /midia: ${sem.join(" ")}`);
  check(/<script type="speculationrules" nonce=/.test(midiaHtml), "Speculation Rules sem nonce");
  // Reescrita no proxy.ts: a página reescrita mantém preload e header Link.
  const viaProxy = await fetch(`${base}/proxy/midia`);
  const viaProxyHtml = await viaProxy.text();
  check(/<title>Mídia \(de proxy\) · oxact<\/title>/.test(viaProxyHtml), "reescrita do proxy sem a metadata da página");
  check(/rel=preload; as=image; fetchpriority=high/.test(viaProxy.headers.get("link") ?? ""), "reescrita do proxy sem o header Link");
  check(/<link rel="preload" as="image" fetchPriority="high"/.test(viaProxyHtml), "reescrita do proxy sem o preload da imagem");
  const link = midia.headers.get("link") ?? "";
  check(/rel=preload; as=font/.test(link), `header Link sem a fonte: ${link}`);
  check(/rel=preload; as=image; fetchpriority=high; imagesrcset=/.test(link), `header Link sem a imagem priority: ${link}`);
  check(/<link rel="preload" href="\/assets\/rrfont-[^"]+" as="font"/.test(midiaHtml), "preload da fonte ausente em /midia");
  check(!/rel="preload"[^>]+as="font"/.test(homeHtml), "preload da fonte de /midia vazou para /");
  check(!(home.headers.get("link") ?? "").includes("as=font"), "header Link de / com fonte de outra rota");
  // Página sem interação: nenhum JS do app, Speculation Rules no lugar do prefetch.
  check(!/type="module"/.test(midiaHtml) && !/modulepreload/.test(midiaHtml), "/midia levou JS");
  check(/<script type="speculationrules"[^>]*>\{"prefetch"/.test(midiaHtml), "Speculation Rules ausentes em /midia");
  check(/<script type="module"/.test(homeHtml) && !/speculationrules/.test(homeHtml), "/ deveria hidratar e não ter Speculation Rules");
  // CSS pequeno: inline, sem <link> para o mesmo arquivo.
  check(/<style data-precedence="default" data-href="\/assets\/layout-[^"]+\.css/.test(homeHtml), "CSS do layout não veio inline");
  check(!/<link rel="stylesheet"[^>]+layout-/.test(homeHtml), "CSS inline e em <link> ao mesmo tempo");
  check((midiaHtml.match(/<script src="\/script-antes\.js"/g) ?? []).length === 1, "beforeInteractive ausente ou duplicado");
  const imageResponse = await fetch(`${base}/_oxact/image?url=%2Ficone.svg&w=64&q=75`);
  check(imageResponse.headers.get("x-content-type-options") === "nosniff", "imagem sem os headers de segurança");
  check(!imageResponse.headers.get("content-encoding"), "imagem passou pela compressão dinâmica");

  // Otimizador: formato pelo Accept, variante do build, SVG intocado.
  const hero = /srcSet="([^" ]+) 640w/.exec(midiaHtml)?.[1].replace(/&amp;/g, "&");
  const image = (accept) => fetch(`${base}${hero}`, { headers: { accept } });
  const avif = await image("image/avif,image/webp,*/*");
  check(avif.headers.get("content-type") === "image/avif", `AVIF: ${avif.headers.get("content-type")}`);
  check(avif.headers.get("x-oxact-image") === "BUILD", `variante não veio do build: ${avif.headers.get("x-oxact-image")}`);
  check(/immutable/.test(avif.headers.get("cache-control") ?? ""), "import com hash sem cache imutável");
  const webp = await image("image/webp,*/*");
  check(webp.headers.get("content-type") === "image/webp", `WebP: ${webp.headers.get("content-type")}`);
  const etag = avif.headers.get("etag");
  const again = await fetch(`${base}${hero}`, { headers: { accept: "image/avif", "if-none-match": etag } });
  check(again.status === 304, `If-None-Match: ${again.status}`);
  const svg = await fetch(`${base}/_oxact/image?url=%2Ficone.svg&w=64&q=75`, { headers: { accept: "image/avif" } });
  const original = await (await fetch(`${base}/icone.svg`)).text();
  check(svg.headers.get("content-type") === "image/svg+xml" && (await svg.text()) === original, "SVG não veio intocado");
  check(/sandbox/.test(svg.headers.get("content-security-policy") ?? ""), "SVG sem CSP sandbox");
  const bad = await fetch(`${base}/_oxact/image?url=%2Ficone.svg&w=641`);
  check(bad.status === 400, `largura fora da allowlist: ${bad.status}`);
  const remote = await fetch(`${base}/_oxact/image?url=${encodeURIComponent("http://169.254.169.254/x.png")}&w=64`);
  check(remote.status === 400, `URL externa fora de remotePatterns: ${remote.status}`);
} else {
  const hero = /srcSet="([^" ]+) 640w/.exec(midiaHtml)?.[1].replace(/&amp;/g, "&");
  const avif = await fetch(`${base}${hero}`, { headers: { accept: "image/avif,image/webp,*/*" } });
  check(avif.status === 200 && avif.headers.get("content-type") === "image/avif", `dev: otimizador ${avif.status} ${avif.headers.get("content-type")}`);
}

// --- Navegador ----------------------------------------------------------------
const page = await launch(chrome);
try {
  if (prod) {
    await page.navigate(`${base}/midia`);
    check(await waitFor(() => page.evaluate("document.readyState === 'complete'"), { timeout: 10000 }), "/midia não carregou");
    const lcp = await page.evaluate(`new Promise((resolve) => {
      new PerformanceObserver((list) => { const e = list.getEntries().at(-1); resolve(e && { time: e.startTime, url: e.url, size: e.size }); })
        .observe({ type: "largest-contentful-paint", buffered: true });
      setTimeout(() => resolve(null), 3000);
    })`);
    // O Chrome ignora no LCP imagens de pouca informação (este gradiente em
    // AVIF tem < 0,05 bit/pixel): aqui basta medir; o benchmark usa uma foto.
    check(lcp !== null, "LCP não medido");
    const hero = await page.evaluate("(() => { const i = document.getElementById('hero'); return { w: i.naturalWidth, src: i.currentSrc, bg: i.style.backgroundImage }; })()");
    check(hero.w > 0 && hero.src.includes("/_oxact/image"), `hero não carregou: ${JSON.stringify(hero)}`);
    check(await waitFor(() => page.evaluate("window.__scriptTeste === 1"), { timeout: 5000 }), `afterInteractive duplicado ou ausente: ${await page.evaluate("window.__scriptTeste")}`);
    check(await waitFor(() => page.evaluate("window.__scriptOcioso?.depoisDoLoad === true"), { timeout: 8000 }), "lazyOnload não rodou depois do load");
    check((await page.evaluate("window.__scriptAntes?.estado")) === "loading", "beforeInteractive não rodou no <head>");
    const font = await waitFor(() => page.evaluate("document.fonts.check('16px ' + getComputedStyle(document.getElementById('titulo')).fontFamily.split(',')[0]) && [...document.fonts].some((f) => f.status === 'loaded')"), { timeout: 5000 });
    check(font, "fonte local não carregou");
    // O Brave desliga Speculation Rules; o Chrome as aceita. Só informativo.
    const speculation = await page.evaluate("HTMLScriptElement.supports?.('speculationrules') ?? false");
    console.log(`LCP /midia: ${lcp ? lcp.time.toFixed(0) : "?"} ms; speculationrules no navegador: ${speculation}`);

    // CSS inline: hidratar e navegar não baixam de novo a mesma folha.
    await page.navigate(`${base}/`);
    const hydrated = await waitFor(
      async () => {
        await page.evaluate("document.getElementById('counter')?.click()");
        return (await page.evaluate("document.getElementById('counter')?.textContent")) !== "Cliques: 0";
      },
      { timeout: 10000, interval: 100 },
    );
    check(hydrated, "/ não hidratou");
    await page.evaluate("document.querySelector('a[href=\"/sobre\"]').click()");
    await waitFor(async () => (await page.evaluate("document.querySelector('h1')?.textContent")) === "Sobre");
    await page.evaluate("document.querySelector('a[href=\"/midia\"]').click()");
    await waitFor(async () => (await page.evaluate("document.querySelector('h1')?.textContent")) === "Mídia");
    await sleep(500);
    const css = await page.evaluate("performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.endsWith('.css'))");
    check(!css.some((n) => /layout-/.test(n)), `CSS inline baixado de novo: ${css.join(", ")}`);
    check(new Set(css).size === css.length, `CSS baixado duas vezes: ${css.join(", ")}`);
    // <Script> na navegação do cliente: carrega uma vez, sem o HTML do servidor.
    check(await waitFor(() => page.evaluate("window.__scriptTeste === 1"), { timeout: 5000 }), `Script na navegação: ${await page.evaluate("window.__scriptTeste")}`);
    await page.evaluate("document.querySelector('a[href=\"/sobre\"]').click()");
    await waitFor(async () => (await page.evaluate("document.querySelector('h1')?.textContent")) === "Sobre");
    await page.evaluate("document.querySelector('a[href=\"/midia\"]').click()");
    await waitFor(async () => (await page.evaluate("document.querySelector('h1')?.textContent")) === "Mídia");
    await sleep(300);
    check((await page.evaluate("window.__scriptTeste")) === 1, "Script rodou de novo ao voltar para a rota");
  } else {
    await page.navigate(`${base}/midia`);
    check(await waitFor(() => page.evaluate("document.getElementById('hero')?.naturalWidth > 0"), { timeout: 15000 }), "dev: hero não carregou");
    // public/ é servido no dev (Fase 11): o <Script> roda como em produção,
    // pelo cliente (em dev toda página hidrata).
    check(await waitFor(() => page.evaluate("window.__scriptTeste === 1"), { timeout: 10000 }), `dev: afterInteractive duplicado ou ausente: ${await page.evaluate("window.__scriptTeste")}`);
    check(await waitFor(() => page.evaluate("window.__scriptOcioso?.depoisDoLoad === true"), { timeout: 10000 }), "dev: lazyOnload não rodou depois do load");
    check((await page.evaluate("window.__scriptAntes?.estado")) === "loading", "dev: beforeInteractive não rodou no <head>");
  }
  const errors = page.errors.filter((e) => !e.includes("Failed to load resource"));
  check(errors.length === 0, `erros no console: ${errors.join(" | ")}`);
  check(page.violations.length === 0, `a CSP bloqueou algo: ${page.violations.join(" | ")}`);
} finally {
  page.close();
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log(`OK: assets (${mode}): imagens, fontes, Script, CSS inline sem duplicar, página sem JS, Speculation Rules`);
