// MCP do `oxact dev` (examples/hello): um cliente MCP mínimo (Streamable
// HTTP, JSON-RPC) que inicializa, lista e chama cada ferramenta. Com o
// navegador, também confere que o console.error da página chega ao MCP.
// Uso: node tests/smoke/mcp.mjs <url-base-do-dev> [chrome-headless]
import { request } from "node:http";
import { launch, waitFor } from "./cdp.mjs";

const [base, chrome] = process.argv.slice(2);
const endpoint = `${base}/_oxact/mcp`;
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

let session;
let seq = 0;
async function rpc(method, params, headers = {}) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(session ? { "mcp-session-id": session } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
  if (method === "initialize") session = response.headers.get("mcp-session-id") ?? undefined;
  const text = response.status === 202 ? "" : await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function tool(name, args = {}) {
  const { body } = await rpc("tools/call", { name, arguments: args });
  if (body?.error) throw new Error(`${name}: ${body.error.message}`);
  check(!body.result.isError, `${name}: isError ${body.result.content?.[0]?.text}`);
  check(body.result.content?.[0]?.type === "text", `${name}: sem conteúdo de texto`);
  return body.result.structuredContent;
}

try {
  // Handshake.
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "teste", version: "1" },
  });
  check(init.body?.result?.protocolVersion === "2025-06-18", `initialize: ${JSON.stringify(init.body)}`);
  check(init.body?.result?.serverInfo?.name === "oxact-dev", "serverInfo");
  check(Boolean(session), "sem Mcp-Session-Id");
  const notified = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  check(notified.status === 202, `notificação: ${notified.status}`);

  const list = await rpc("tools/list", {});
  const names = list.body.result.tools.map((t) => t.name).sort();
  const expected = ["get_build_report", "get_cache_stats", "get_config", "get_errors", "get_logs", "get_render_times", "list_routes"];
  check(JSON.stringify(names) === JSON.stringify(expected), `tools/list: ${names.join(", ")}`);
  check(list.body.result.tools.every((t) => t.inputSchema?.type === "object"), "inputSchema");

  // Rotas: tipo, policy e cache.
  const { routes } = await tool("list_routes");
  const guia = routes.find((r) => r.path === "/guias/[slug]");
  check(guia?.ssg?.generateStaticParams === true && guia?.ssg?.dynamicParams === false, `SSG da rota: ${JSON.stringify(guia)}`);
  check(guia?.cache?.revalidate === 31536000, "cache da rota estática");
  check(routes.find((r) => r.path === "/admin")?.policies?.length > 0, "policy de /admin");
  check(routes.find((r) => r.path === "/api/eco")?.kind === "route", "route handler");
  check(routes.find((r) => r.path === "/tarefas")?.cache?.tags?.includes("tarefas"), "cache de /tarefas");

  // Erro de SSR: a stack aponta o arquivo do app (source map do Vite).
  await (await fetch(`${base}/quebra`)).text();
  const errors = await waitFor(async () => {
    const { errors } = await tool("get_errors", { limit: 20 });
    return errors.find((e) => /falha proposital/.test(`${e.message}\n${e.stack ?? ""}`)) ? errors : undefined;
  }, { timeout: 5000, interval: 100 });
  const ssr = errors?.find((e) => /falha proposital/.test(`${e.message}\n${e.stack ?? ""}`));
  check(ssr && /app\/quebra\/page\.tsx:2:/.test(ssr.stack ?? ""), `stack do erro de SSR: ${ssr?.stack}`);

  // Logs do servidor e tempo por rota.
  const logs = await tool("get_logs", { source: "all", limit: 200 });
  check(logs.logs.some((l) => l.source === "console" && /falha proposital/.test(l.message)), "console do V8 nos logs");
  const times = await tool("get_render_times", { sort: "recent" });
  const quebra = times.routes.find((r) => r.path === "/quebra");
  check(quebra?.lastStatus === 500 && quebra.count >= 1, `tempo de /quebra: ${JSON.stringify(quebra)}`);

  const cache = await tool("get_cache_stats");
  check(typeof cache.shared?.entries === "number", "cache");
  const config = await tool("get_config");
  check(config.config?.redirects?.length > 0, `config: ${JSON.stringify(config.config).slice(0, 200)}`);
  const build = await tool("get_build_report");
  check("build" in build, "build report");

  // Navegador: o console.error da página chega ao MCP.
  if (chrome) {
    const page = await launch(chrome);
    try {
      await page.navigate(`${base}/sobre`);
      await waitFor(() => page.evaluate("Boolean(window.__oxact_dev_log)"), { timeout: 15000, interval: 50 });
      await page.evaluate("console.error(new Error('erro do navegador para o MCP'))");
      const browserLog = await waitFor(async () => {
        const { logs } = await tool("get_logs", { source: "browser" });
        return logs.find((l) => l.message.includes("erro do navegador para o MCP"));
      }, { timeout: 5000, interval: 100 });
      check(Boolean(browserLog), "console.error do navegador não chegou");
    } finally {
      page.close();
    }
  }

  // Ferramenta inexistente: erro JSON-RPC.
  const unknown = await rpc("tools/call", { name: "nao_existe", arguments: {} });
  check(unknown.body?.error?.code === -32602, `ferramenta desconhecida: ${JSON.stringify(unknown.body)}`);
  // Só localhost: outro Host (DNS rebinding) ou outra origem.
  // (o fetch do Node não deixa trocar o Host: node:http deixa)
  const rebinding = await new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const req = request(
      { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { host: "evil.example", "content-type": "application/json" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
  });
  check(rebinding === 403, `Host de fora: ${rebinding}`);
  const origin = await rpc("ping", {}, { origin: "https://evil.example" });
  check(origin.status === 403, `Origin de fora: ${origin.status}`);
} catch (error) {
  failures.push(String(error?.stack ?? error));
}

if (failures.length) {
  for (const failure of failures) console.error(`FALHOU: ${failure}`);
  process.exit(1);
}
console.log("OK: MCP do dev (initialize, tools/list, rotas, erro de SSR com source map, logs, tempos, cache, config, build, só localhost)");
