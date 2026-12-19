// Fase 11 por HTTP (examples/hello): route handlers, SSE, oxact.config,
// proxy, metadata, sitemap/robots/manifest, error.tsx no SSR, 401/403 e public/.
// Uso: node tests/smoke/http.mjs <url-base> [dev|prod]
const [base, mode = "prod"] = process.argv.slice(2);
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const get = async (path, init) => {
  try {
    return await fetch(`${base}${path}`, { redirect: "manual", ...init });
  } catch (error) {
    throw new Error(`${init?.method ?? "GET"} ${path}: ${error.cause?.code ?? error.cause?.message ?? error.message}`);
  }
};
const html = async (path, init) => {
  const response = await get(path, init);
  return { response, text: await response.text() };
};
/** CSP com nonce: o header e os scripts da página usam o mesmo nonce. */
function checkNonce(response, text, where) {
  const csp = response.headers.get("content-security-policy") ?? "";
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  check(Boolean(nonce), `${where}: sem CSP com nonce (${csp})`);
  const scripts = [...text.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  check(scripts.length > 0 && scripts.every((tag) => tag.includes(`nonce="${nonce}"`)), `${where}: script sem o nonce da CSP`);
}
const h1 = (text) => /<h1[^>]*>([^<]*)<\/h1>/.exec(text)?.[1];
const title = (text) => /<title>([^<]*)<\/title>/.exec(text)?.[1];

// --- Route handlers ---------------------------------------------------------
{
  const response = await get("/api/eco?q=oi", { headers: { "accept-language": "pt-BR" } });
  const body = await response.json();
  check(response.status === 200, `GET /api/eco: ${response.status}`);
  check(body.metodo === "GET" && body.busca === "oi", `GET /api/eco: ${JSON.stringify(body)}`);
  check(body.idioma === "pt-BR", `headers() no route handler: ${body.idioma}`);
  const cookie = response.headers.get("set-cookie") ?? "";
  check(/^visitas=1; Path=\/; Max-Age=3600; HttpOnly; (Secure; )?SameSite=Lax$/.test(cookie), `cookie: ${cookie}`);
  check(response.headers.get("x-exemplo") === "api", "headers da config no route handler");
  check(response.headers.get("cache-control") === "no-store", "route handler sem cache por padrão");
}
{
  const response = await get("/api/eco", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nome: "ana" }),
  });
  const body = await response.json();
  check(response.status === 201 && body.recebido?.nome === "ana", `POST /api/eco: ${response.status} ${JSON.stringify(body)}`);
}
{
  const response = await get("/api/eco", { method: "DELETE" });
  check(response.status === 405, `DELETE /api/eco: ${response.status}`);
  check(response.headers.get("allow") === "GET, POST, HEAD, OPTIONS", `Allow: ${response.headers.get("allow")}`);
  const options = await get("/api/eco", { method: "OPTIONS" });
  check(options.status === 204 && options.headers.get("allow")?.includes("POST"), `OPTIONS: ${options.status}`);
  const head = await get("/api/eco", { method: "HEAD" });
  check(head.status === 200 && (await head.text()) === "", `HEAD: ${head.status}`);
}
{
  // Corpo acima do limite (1 MiB): 413 no Rust, antes do JS.
  const response = await get("/api/eco", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ x: "a".repeat(1024 * 1024 + 10) }),
  });
  check(response.status === 413, `corpo grande: ${response.status}`);
}

// --- Headers de segurança e compressão nos route handlers ------------------
{
  const eco = await get("/api/eco");
  await eco.arrayBuffer();
  check(eco.headers.get("x-content-type-options") === "nosniff", "headers de segurança no route handler");
  const recusado = await get("/api/eco", { method: "DELETE" });
  check(recusado.headers.get("x-content-type-options") === "nosniff", "headers de segurança no 405 do Rust");
  const grande = await get("/api/eco", {
    method: "POST",
    headers: { "content-type": "application/json", "accept-encoding": "br, gzip" },
    body: JSON.stringify({ texto: "oxact ".repeat(500) }),
  });
  const corpo = await grande.json();
  check(corpo.recebido?.texto?.length === 5000, "JSON comprimido chega inteiro");
  if (mode === "prod") {
    check(["br", "gzip", "zstd"].includes(grande.headers.get("content-encoding")), `JSON do route handler comprimido: ${grande.headers.get("content-encoding")}`);
    check(grande.headers.get("vary")?.includes("accept-encoding"), "Vary: accept-encoding no route handler");
  }
  const proxy = await get("/proxy/resposta");
  await proxy.arrayBuffer();
  check(proxy.headers.get("x-content-type-options") === "nosniff", "headers de segurança na resposta direta do proxy");
}

// --- SSE: os eventos chegam enquanto a resposta ainda está aberta ----------
{
  const started = Date.now();
  // Mesmo pedindo compressão, SSE sai sem ela (nada fica preso num buffer).
  const response = await get("/api/relogio?n=5", { headers: { "accept-encoding": "br, gzip, zstd" } });
  check(response.headers.get("content-encoding") === null, `SSE sem compressão: ${response.headers.get("content-encoding")}`);
  check(response.headers.get("content-type") === "text/event-stream", `SSE content-type: ${response.headers.get("content-type")}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let firstAt = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (!firstAt && text.includes("data:")) firstAt = Date.now() - started;
  }
  const total = Date.now() - started;
  const events = text.split("\n\n").filter(Boolean);
  check(events.length === 5 && events[4] === 'data: {"tick":5}', `SSE: ${JSON.stringify(text)}`);
  check(firstAt > 0 && total - firstAt >= 250, `SSE em streaming: primeiro evento em ${firstAt} ms, fim em ${total} ms`);
}

// --- oxact.config: redirects, rewrites, headers -------------------------
{
  const response = await get("/blog/guia/rotas?x=1");
  check(response.status === 308, `redirect da config: ${response.status}`);
  check(new URL(response.headers.get("location"), base).pathname === "/docs/guia/rotas", `Location: ${response.headers.get("location")}`);
  check(response.headers.get("location")?.endsWith("?x=1"), "redirect mantém a query");
  const { response: rewrite, text } = await html("/ajuda");
  check(rewrite.status === 200 && h1(text) === "Sobre", `rewrite /ajuda: ${rewrite.status} ${h1(text)}`);
}

// --- app/proxy.ts -----------------------------------------------------------
{
  const sobre = await get("/sobre");
  check(sobre.headers.get("x-proxy") === "1", "proxy: next() com header");
  const home = await get("/");
  check(home.headers.get("x-proxy") === null, "proxy fora do matcher não roda");
  const resposta = await get("/proxy/resposta");
  check((await resposta.json()).de === "proxy", "proxy: resposta direta");
  const { text } = await html("/proxy/reescrita");
  check(h1(text) === "Sobre", `proxy: rewrite: ${h1(text)}`);
  const painel = await get("/painel/x");
  check(painel.status === 307 && new URL(painel.headers.get("location")).pathname === "/conta", `proxy: redirect ${painel.status}`);
  const liberado = await get("/painel/x", { headers: { cookie: "painel=1" } });
  check(liberado.status === 404, `proxy: com o cookie segue para a rota: ${liberado.status}`);
}

// --- Metadata ---------------------------------------------------------------
{
  const { text } = await html("/sobre");
  check(title(text) === "Sobre · oxact", `title.template: ${title(text)}`);
  check(text.includes('<link rel="canonical" href="https://exemplo.com/sobre"/>'), "canonical com metadataBase");
  check(text.includes('<meta property="og:site_name" content="oxact hello"/>'), "Open Graph do layout");
  const tarefa = await html("/tarefas/1");
  check(title(tarefa.text) === "Tarefa 1 · oxact", `generateMetadata: ${title(tarefa.text)}`);
  check(tarefa.text.includes('<meta property="og:title" content="Rotas por arquivos"/>'), "og:title gerado");
  // /tarefas/[id] não tem interação: sai sem JS (Fase 12), então não há
  // payload de hidratação. Numa página que hidrata, a metadata vai nele.
  if (/<script type="module"/.test(tarefa.text)) check(tarefa.text.includes('"metadata":{'), "metadata vai na hidratação");
  else check(!tarefa.text.includes("self.__oxact="), "página sem JS com payload de hidratação");
}

// --- sitemap, robots, manifest ---------------------------------------------
{
  const sitemap = await get("/sitemap.xml");
  const xml = await sitemap.text();
  check(sitemap.headers.get("content-type")?.startsWith("application/xml"), "sitemap content-type");
  check(xml.includes("<loc>https://exemplo.com/sobre</loc>") && xml.includes("<lastmod>2026-11-21</lastmod>"), `sitemap: ${xml}`);
  const robots = await (await get("/robots.txt")).text();
  check(robots.includes("Disallow: /admin") && robots.includes("Sitemap: https://exemplo.com/sitemap.xml"), `robots: ${robots}`);
  const manifest = await get("/manifest.webmanifest");
  check(manifest.headers.get("content-type")?.startsWith("application/manifest+json"), "manifest content-type");
  check((await manifest.json()).short_name === "hello", "manifest");
  if (mode === "prod") {
    check(sitemap.headers.get("cache-control")?.includes("s-maxage="), `sitemap em cache: ${sitemap.headers.get("cache-control")}`);
  }
}

// --- error.tsx no SSR -------------------------------------------------------
{
  const { response, text } = await html("/quebra");
  check(response.status === 500, `/quebra: ${response.status}`);
  check(h1(text) === "Algo deu errado", `error.tsx no SSR: ${h1(text)}`);
  check(text.includes('"error":{"level":0'), "o erro vai na hidratação");
  if (mode === "prod") check(!text.includes("falha proposital"), "o texto do erro não vaza em produção");
  else check(text.includes("falha proposital"), "em dev a mensagem aparece");
  check(response.headers.get("cache-control") === "no-store", "500 sem cache");
  if (mode === "prod") checkNonce(response, text, "error.tsx");
}

// --- 401/403: policy no Rust ------------------------------------------------
{
  const { response, text } = await html("/admin");
  check(response.status === 401 && h1(text) === "Entre para continuar", `policy 401: ${response.status} ${h1(text)}`);
  if (mode === "prod") checkNonce(response, text, "401");
  const data = await (await get("/_oxact/data?url=/admin", { headers: { "x-oxact-data": "1" } })).json();
  check(data.status === 401, `policy também no /_oxact/data: ${JSON.stringify(data)}`);
  const sub = await get("/admin/financeiro");
  check(sub.status === 401, `policy do layout vale para a subárvore: ${sub.status}`);
}

// --- headers() fora do ISR, public/ e 404 ----------------------------------
{
  const { response, text } = await html("/stats", { headers: { "accept-language": "pt-BR" } });
  check(text.includes("pt-BR"), "headers() no loader");
  check(response.headers.get("cache-control") === "private, no-store", `página dinâmica: ${response.headers.get("cache-control")}`);
  const ola = await get("/ola.txt");
  check(ola.status === 200 && (await ola.text()).includes("Olá do public/"), `public/: ${ola.status}`);
  const nada = await get("/nao-existe");
  check(nada.status === 404, `404: ${nada.status}`);
}

// --- Rate limit no Rust (por último: gasta a cota do IP) --------------------
{
  let limited = null;
  for (let i = 0; i < 40 && !limited; i++) {
    const response = await get("/api/eco");
    await response.arrayBuffer();
    if (response.status === 429) limited = response;
  }
  check(limited !== null, "rate limit do route handler (30/min) nunca respondeu 429");
  check(limited?.headers.get("retry-after") === "60", `Retry-After: ${limited?.headers.get("retry-after")}`);
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: HTTP da Fase 11 (route handlers, SSE, compressão, headers de segurança, CSP, config, proxy, metadata, sitemap, error.tsx, 401/403, public/)");
