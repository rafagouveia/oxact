// Fase 15: WebSocket nativo (cliente Node e navegador), cron e sessão com
// rotação de chave, renovação deslizante e revogação. Em produção, nos dois
// modos de HTTP (na thread do isolate e compartilhado), e o WebSocket também
// em dev. Cria um app temporário ligado aos pacotes deste clone (`link:`).
// Com `rsc` no fim, o mesmo app no modo RSC (ADR-0014): o `route.ts` com
// `WEBSOCKET` funciona igual (os route handlers ficam no grafo ssr).
// Uso: node tests/smoke/realtime.mjs <oxact> <navegador> [porta-base] [rsc]
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch } from "./cdp.mjs";

const [binary, chrome, portBase = "3830", mode] = process.argv.slice(2);
const rsc = mode === "rsc";
if (!binary || !chrome) {
  console.error("uso: node tests/smoke/realtime.mjs <oxact> <navegador> [porta-base]");
  process.exit(2);
}
const repo = resolve(import.meta.dirname, "../..");
const app = mkdtempSync(join(tmpdir(), "rr-realtime-"));
const failures = [];
const numbers = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};
const link = (name) => `link:${join(repo, "packages", name)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const files = {
  "package.json": JSON.stringify({
    name: "realtime-smoke",
    private: true,
    type: "module",
    dependencies: {
      "@oxact/client": link("client"),
      "@oxact/router": link("router"),
      "@oxact/server": link("server"),
      react: "19.3.1",
      "react-dom": "19.3.1",
      zod: "4.6.7",
    },
    devDependencies: { "@oxact/vite": link("vite"), "@vitejs/plugin-react": "6.3.0", vite: "8.3.8" },
  }),
  "vite.config.ts": [
    'import { oxact } from "@oxact/vite";',
    'import react from "@vitejs/plugin-react";',
    'import { defineConfig } from "vite";',
    "export default defineConfig({ plugins: [react(), oxact()] });",
  ].join("\n"),
  // i18n (Fase 15D): o WebSocket dentro de [lang] passa pela negociação e
  // pelo proxy com o locale, como as páginas.
  "oxact.config.ts": [
    'import { defineConfig } from "@oxact/vite";',
    `export default defineConfig({ ${rsc ? "rsc: true, " : ""}i18n: { locales: ["pt", "en"], defaultLocale: "pt" } });`,
  ].join("\n"),
  "app/[lang]/chat/route.ts": [
    'import { defineWebSocket } from "@oxact/server/websocket";',
    'import { draftMode, getLocale } from "@oxact/server/headers";',
    "export const WEBSOCKET = defineWebSocket({",
    "  open(ws) { ws.send(JSON.stringify({ lang: ws.params.lang, locale: getLocale(), draft: draftMode().isEnabled })); },",
    "});",
  ].join("\n"),
  // O proxy vê o locale: recusa o upgrade em inglês com ?bloqueia.
  "app/proxy.ts": [
    'import { ProxyResponse, type ProxyRequest } from "@oxact/server/proxy";',
    'import { getLocale } from "@oxact/server/headers";',
    'export const config = { matcher: ["/:lang/chat"] };',
    "export function proxy(request: ProxyRequest) {",
    '  if (request.nextUrl.searchParams.has("bloqueia") && getLocale() === "en") return new Response("não", { status: 403 });',
    "  return ProxyResponse.next();",
    "}",
  ].join("\n"),
  "app/api/draft/route.ts": [
    'import { draftMode } from "@oxact/server/headers";',
    'export function GET() { draftMode().enable(); return new Response("ok"); }',
  ].join("\n"),
  // O cron roda fora de requisição: sem draft e sem locale.
  "app/cron/contexto.ts": [
    'import { cache } from "@oxact/server/cache";',
    'import { getLocale, isDraftRequest } from "@oxact/server/headers";',
    'export const schedule = "* * * * * *";',
    "export default function () {",
    "  let locale: string;",
    "  try { locale = getLocale(); } catch { locale = \"fora\"; }",
    '  cache.set("contexto", { draft: isDraftRequest(), locale }, { ttl: 3600 });',
    "}",
  ].join("\n"),
  "app/layout.tsx": [
    "export default function Layout({ children }: { children: React.ReactNode }) {",
    '  return <html lang="pt-BR"><head><meta charSet="utf-8" /></head><body>{children}</body></html>;',
    "}",
  ].join("\n"),
  // O navegador abre o WebSocket depois de hidratar e mostra o que chega.
  "app/page.tsx": [
    // No modo RSC, uma página com estado é um Client Component.
    ...(rsc ? ['"use client";'] : []),
    'import { useEffect, useState } from "react";',
    // As actions só entram no bundle importadas por alguma página.
    'import { entrar, revogar, sairDeTodos } from "./auth";',
    "export const actions = [entrar, revogar, sairDeTodos];",
    "export default function Home() {",
    "  const [log, setLog] = useState<string[]>([]);",
    "  useEffect(() => {",
    '    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat`);',
    "    ws.onmessage = (e) => setLog((l) => [...l, String(e.data)]);",
    '    ws.onopen = () => ws.send("do navegador");',
    "    return () => ws.close();",
    "  }, []);",
    '  return <main><h1>Chat</h1><ul id="log">{log.map((m, i) => <li key={i}>{m}</li>)}</ul></main>;',
    "}",
  ].join("\n"),
  "app/api/chat/route.ts": [
    'import { defineWebSocket, publish } from "@oxact/server/websocket";',
    'export function GET() { return new Response("use WebSocket", { status: 426 }); }',
    "export const WEBSOCKET = defineWebSocket<{ nome: string; n: number }>({",
    "  maxPayload: 1024,",
    "  messageRateLimit: { max: 50, perSeconds: 1 },",
    "  timeout: 1,",
    "  open(ws) {",
    '    ws.data = { nome: ws.session?.user ?? "anon", n: 0 };',
    '    ws.subscribe("sala");',
    '    ws.send(JSON.stringify({ tipo: "ola", id: ws.id }));',
    "  },",
    "  async message(ws, msg) {",
    "    ws.data.n++;",
    '    if (typeof msg !== "string") { ws.send(msg); return; }',
    '    if (msg === "quebra") throw new Error("de propósito");',
    '    if (msg === "lento") { await new Promise((r) => setTimeout(r, 5000)); return; }',
    '    if (msg === "fecha") { ws.close(4000, "tchau"); return; }',
    '    if (msg.startsWith("sala:")) { ws.publish("sala", msg.slice(5)); return; }',
    "    ws.send(JSON.stringify({ eco: msg, n: ws.data.n, nome: ws.data.nome }));",
    "  },",
    '  close(ws, code) { publish("sala", `saiu:${ws.data?.nome}:${code}`); },',
    '  error(ws, error) { ws.send(`erro:${(error as Error).message}`); },',
    "});",
  ].join("\n"),
  "app/api/privado/route.ts": [
    'import { defineWebSocket } from "@oxact/server/websocket";',
    'export const policy = { type: "authenticated" } as const;',
    "export const WEBSOCKET = defineWebSocket({",
    "  open(ws) { ws.send(`oi ${ws.session?.user}`); },",
    '  message(ws, msg) { ws.send(`${ws.session?.user}:${String(msg)}`); },',
    "});",
  ].join("\n"),
  "app/api/limite/route.ts": [
    'import { defineWebSocket } from "@oxact/server/websocket";',
    "export const WEBSOCKET = defineWebSocket({ maxConnectionsPerIp: 2, open(ws) { ws.send(\"ok\"); } });",
  ].join("\n"),
  "app/api/publicar/route.ts": [
    'import { publish, subscribers } from "@oxact/server/websocket";',
    "export async function POST(request: Request) {",
    '  const sent = publish("sala", await request.text());',
    '  return Response.json({ sent, subscribers: subscribers("sala") });',
    "}",
  ].join("\n"),
  "app/api/cron/route.ts": [
    'import { cache } from "@oxact/server/cache";',
    "export function GET() {",
    '  return Response.json({ tiques: cache.get<number>("tiques") ?? 0, lento: cache.get("lento") ?? [] });',
    "}",
  ].join("\n"),
  "app/api/contexto/route.ts": [
    'import { cache } from "@oxact/server/cache";',
    'export function GET() { return Response.json({ contexto: cache.get("contexto") ?? null }); }',
  ].join("\n"),
  "app/api/eu/route.ts": [
    'import { headers } from "@oxact/server/headers";',
    "export function GET() { return new Response(\"ok\"); }",
  ].join("\n"),
  "app/auth.ts": [
    '"use server";',
    'import { action } from "@oxact/server/actions";',
    'import { z } from "zod";',
    'export const entrar = action({ input: z.object({ usuario: z.string() }), policy: "public", rateLimit: { max: 100, perSeconds: 60 } }, ({ usuario }, { session }) => {',
    "  session.signIn(usuario);",
    "  return usuario;",
    "});",
    'export const revogar = action({ input: z.object({}), policy: "authenticated" }, (_i, { session }) => { session.revoke(); });',
    'export const sairDeTodos = action({ input: z.object({}), policy: "authenticated" }, (_i, { session }) => { session.revokeAll(); });',
  ].join("\n"),
  // A cada segundo: conta (no cache compartilhado) e avisa quem está na sala.
  "app/cron/tique.ts": [
    'import { cache } from "@oxact/server/cache";',
    'import { publish } from "@oxact/server/websocket";',
    'export const schedule = "* * * * * *";',
    "export default function () {",
    '  const n = (cache.get<number>("tiques") ?? 0) + 1;',
    '  cache.set("tiques", n, { ttl: 3600 });',
    '  publish("sala", `tique:${n}`);',
    "}",
  ].join("\n"),
  // Leva 2,5 s e é agendada a cada segundo: nunca pode rodar duas ao mesmo tempo.
  "app/cron/lento.ts": [
    'import { cache } from "@oxact/server/cache";',
    'export const schedule = "* * * * * *";',
    "export default async function () {",
    "  const start = Date.now();",
    "  await new Promise((r) => setTimeout(r, 2500));",
    '  const list = cache.get<number[][]>("lento") ?? [];',
    "  list.push([start, Date.now()]);",
    '  cache.set("lento", list, { ttl: 3600 });',
    "}",
  ].join("\n"),
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(app, file, ".."), { recursive: true });
  writeFileSync(join(app, file), content);
}

const pnpm = process.env.PNPM ?? "pnpm";
const [command, ...prefix] = pnpm.split(" ");
execFileSync(command, [...prefix, "install", "--prefer-offline", "--ignore-workspace"], { cwd: app, stdio: "inherit" });

const SECRET_A = "a".repeat(40);
const SECRET_B = "b".repeat(40);
const processes = new Set();

function start(args, env = {}) {
  const child = spawn(binary, args, {
    cwd: app,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, RUST_LOG: "info", ...env },
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      log += chunk;
    });
  }
  processes.add(child);
  const exited = new Promise((r) => child.on("exit", r));
  return {
    log: () => log,
    exited,
    signal(name = "SIGTERM") {
      try {
        process.kill(-child.pid, name);
      } catch {}
    },
    async stop() {
      this.signal();
      await Promise.race([exited, sleep(10_000)]);
      processes.delete(child);
    },
  };
}

async function waitUp(url) {
  for (let i = 0; i < 300; i++) {
    try {
      const response = await fetch(url);
      await response.arrayBuffer();
      return true;
    } catch {}
    await sleep(100);
  }
  return false;
}

/** Cliente WebSocket (o do Node 24) com fila de mensagens e o close. */
function connect(url, options = {}) {
  // O WebSocket do Node (undici) aceita headers no segundo argumento.
  const ws = new WebSocket(url, { protocols: options.protocols ?? [], headers: options.headers });
  ws.binaryType = "arraybuffer";
  const queue = [];
  const waiters = [];
  const closed = new Promise((resolve) => ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })));
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  ws.addEventListener("message", (e) => {
    const waiter = waiters.shift();
    if (waiter) waiter(e.data);
    else queue.push(e.data);
  });
  return {
    ws,
    opened,
    closed,
    next(ms = 3000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return Promise.race([new Promise((r) => waiters.push(r)), sleep(ms).then(() => undefined)]);
    },
    async nextMatching(predicate, ms = 3000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const message = await this.next(deadline - Date.now());
        if (message === undefined) return undefined;
        if (predicate(message)) return message;
      }
      return undefined;
    },
  };
}

/** Status da resposta a um pedido de upgrade (101 ou a recusa). */
function upgradeStatus(base, path, headers = {}) {
  return new Promise((resolveStatus) => {
    const { hostname, port } = new URL(base);
    const request = http.request({
      hostname,
      port,
      path,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
        ...headers,
      },
    });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolveStatus(response.statusCode);
    });
    request.on("response", (response) => {
      response.resume();
      resolveStatus(response.statusCode);
    });
    request.on("error", () => resolveStatus(0));
    request.end();
  });
}

const actionId = (file, name) => createHash("sha256").update(`${file}#${name}`).digest("base64url").slice(0, 16);

async function callAction(base, name, input, cookie) {
  const response = await fetch(`${base}/_oxact/action/${actionId("app/auth.ts", name)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oxact-action": "1",
      "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ input }),
  });
  const setCookie = response.headers.getSetCookie().find((c) => c.startsWith("rr_session="));
  return { status: response.status, body: await response.json(), cookie: setCookie?.split(";")[0] };
}

const kidOf = (cookie) => cookie?.slice("rr_session=".length).split(".")[0];

async function websocketChecks(base, label) {
  const wsBase = base.replace("http", "ws");
  const origin = { origin: base };

  // Eco, ws.data entre eventos (qualquer isolate atende) e o ola com o id.
  const a = connect(`${wsBase}/api/chat`, { headers: origin });
  check(await a.opened, `${label}: não abriu`);
  const hello = JSON.parse((await a.next()) ?? "{}");
  check(hello.tipo === "ola" && hello.id > 0, `${label}: ola ${JSON.stringify(hello)}`);
  a.ws.send("x");
  const first = JSON.parse((await a.next()) ?? "{}");
  a.ws.send("y");
  const second = JSON.parse((await a.next()) ?? "{}");
  check(first.eco === "x" && first.n === 1 && second.n === 2 && second.nome === "anon", `${label}: eco ${JSON.stringify([first, second])}`);

  // Binário volta igual.
  a.ws.send(new Uint8Array([1, 2, 3, 250]));
  const bytes = await a.next();
  check(bytes instanceof ArrayBuffer && Buffer.from(bytes).equals(Buffer.from([1, 2, 3, 250])), `${label}: binário`);

  // Pub/sub: B recebe o que A publica; A não recebe o próprio.
  const b = connect(`${wsBase}/api/chat`, { headers: origin });
  await b.opened;
  await b.next();
  a.ws.send("sala:oi");
  check((await b.nextMatching((m) => m === "oi")) === "oi", `${label}: pub/sub`);
  // Um route handler publica no mesmo tópico.
  const published = await (await fetch(`${base}/api/publicar`, { method: "POST", body: "do http" })).json();
  check(published.sent >= 2, `${label}: publish de route handler ${JSON.stringify(published)}`);
  check((await a.nextMatching((m) => m === "do http")) === "do http", `${label}: a não recebeu o publish`);
  check((await b.nextMatching((m) => m === "do http")) === "do http", `${label}: b não recebeu o publish`);

  // error(): a mensagem lançou, o handler respondeu e a conexão segue.
  a.ws.send("quebra");
  check((await a.nextMatching((m) => String(m).startsWith("erro:"))) === "erro:de propósito", `${label}: error()`);
  a.ws.send("z");
  check(JSON.parse((await a.nextMatching((m) => String(m).includes("eco"))) ?? "{}").eco === "z", `${label}: conexão caiu após error()`);

  // close do servidor com código próprio; o close do JS avisa a sala.
  a.ws.send("fecha");
  const closedA = await Promise.race([a.closed, sleep(3000)]);
  check(closedA?.code === 4000 && closedA.reason === "tchau", `${label}: close do servidor ${JSON.stringify(closedA)}`);
  check((await b.nextMatching((m) => m === "saiu:anon:4000")) !== undefined, `${label}: close() do JS`);

  // Prazo do evento (timeout: 1): close 1011.
  const slow = connect(`${wsBase}/api/chat`, { headers: origin });
  await slow.opened;
  await slow.next();
  slow.ws.send("lento");
  const closedSlow = await Promise.race([slow.closed, sleep(4000)]);
  check(closedSlow?.code === 1011, `${label}: prazo do evento ${JSON.stringify(closedSlow)}`);

  // Mensagem maior que maxPayload: 1009.
  const big = connect(`${wsBase}/api/chat`, { headers: origin });
  await big.opened;
  await big.next();
  big.ws.send("x".repeat(2000));
  const closedBig = await Promise.race([big.closed, sleep(3000)]);
  check(closedBig?.code === 1009, `${label}: frame grande ${JSON.stringify(closedBig)}`);

  // Rate limit de mensagens (50/s): 1008.
  const flood = connect(`${wsBase}/api/chat`, { headers: origin });
  await flood.opened;
  for (let i = 0; i < 80; i++) flood.ws.send(`m${i}`);
  const closedFlood = await Promise.race([flood.closed, sleep(3000)]);
  check(closedFlood?.code === 1008, `${label}: rate limit de mensagens ${JSON.stringify(closedFlood)}`);

  // Portão antes do upgrade.
  check((await upgradeStatus(base, "/api/chat", { origin: base })) === 101, `${label}: upgrade comum`);
  check((await upgradeStatus(base, "/api/chat", { origin: "http://mal.example" })) === 403, `${label}: origem de fora`);
  check((await upgradeStatus(base, "/api/privado", { origin: base })) === 401, `${label}: privado sem sessão`);
  check((await upgradeStatus(base, "/api/chat", { "sec-websocket-version": "8" })) === 426, `${label}: versão`);
  const limit = [connect(`${wsBase}/api/limite`), connect(`${wsBase}/api/limite`)];
  await Promise.all(limit.map((c) => c.next()));
  check((await upgradeStatus(base, "/api/limite")) === 429, `${label}: conexões por IP`);
  for (const c of limit) c.ws.close();
  // GET comum na mesma rota: o route handler.
  check((await fetch(`${base}/api/chat`)).status === 426, `${label}: GET sem upgrade`);

  // Sessão: policy, e revokeAll derruba a conexão aberta (1008) e o cookie.
  const login = await callAction(base, "entrar", { usuario: "ana" });
  check(login.status === 200 && login.cookie, `${label}: login ${login.status}`);
  const priv = connect(`${wsBase}/api/privado`, { headers: { ...origin, cookie: login.cookie } });
  check((await priv.next()) === "oi ana", `${label}: privado com sessão`);
  const revoked = await callAction(base, "sairDeTodos", {}, login.cookie);
  check(revoked.status === 200 && revoked.cookie?.includes("rr_session=") , `${label}: revokeAll ${revoked.status}`);
  priv.ws.send("depois");
  const closedPriv = await Promise.race([priv.closed, sleep(3000)]);
  check(closedPriv?.code === 1008, `${label}: sessão revogada não fechou ${JSON.stringify(closedPriv)}`);
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: login.cookie })) === 401, `${label}: cookie revogado abriu`);
  const page = await fetch(`${base}/api/eu`, { headers: { cookie: login.cookie } });
  check(page.headers.getSetCookie().some((c) => c.startsWith("rr_session=;") && c.includes("Max-Age=0")), `${label}: cookie revogado não foi apagado`);
  // session.revoke(): só esta sessão.
  const one = await callAction(base, "entrar", { usuario: "bia" });
  const two = await callAction(base, "entrar", { usuario: "bia" });
  check((await callAction(base, "revogar", {}, one.cookie)).status === 200, `${label}: revoke`);
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: one.cookie })) === 401, `${label}: sessão revogada abriu`);
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: two.cookie })) === 101, `${label}: revoke derrubou outra sessão`);
  // i18n: o upgrade negocia o locale como uma página (o redirect, que um
  // cliente WebSocket não segue, vira rewrite) e passa pelo proxy com ele.
  const localized = async (path, headers = {}) => {
    const c = connect(`${wsBase}${path}`, { headers: { ...origin, ...headers } });
    const message = await c.next(5000);
    c.ws.close();
    return JSON.parse(message ?? "{}");
  };
  const en = await localized("/en/chat");
  check(en.lang === "en" && en.locale === "en" && en.draft === false, `${label}: /en/chat ${JSON.stringify(en)}`);
  // Sem prefixo: o locale padrão por rewrite, como uma página (a negociação
  // pelo Accept-Language só vale para `/`).
  const fallback = await localized("/chat", { "accept-language": "en-US,en;q=0.9" });
  check(fallback.lang === "pt" && fallback.locale === "pt", `${label}: /chat padrão ${JSON.stringify(fallback)}`);
  // O padrão com prefixo: a página levaria 307 para /chat; o upgrade segue
  // direto para a rota (cliente WebSocket não segue redirect).
  const canonical = await localized("/pt/chat");
  check(canonical.lang === "pt" && canonical.locale === "pt", `${label}: /pt/chat ${JSON.stringify(canonical)}`);
  check((await fetch(`${base}/pt/chat`, { redirect: "manual" })).status === 307, `${label}: GET /pt/chat sem o 307 da página`);
  check((await upgradeStatus(base, "/en/chat?bloqueia=1", { origin: base })) === 403, `${label}: o proxy não viu o locale do upgrade`);
  check((await upgradeStatus(base, "/chat?bloqueia=1", { origin: base })) === 101, `${label}: o proxy recusou o pt`);
  // Draft mode: o cookie assinado pelo Rust chega ao open; o de sessão não
  // serve de draft, nem o contrário.
  const draftCookie = (await fetch(`${base}/api/draft`)).headers
    .getSetCookie()
    .find((c) => c.startsWith("rr_draft="))
    ?.split(";")[0];
  check(draftCookie, `${label}: sem cookie de draft`);
  const inDraft = await localized("/en/chat", { cookie: draftCookie });
  check(inDraft.draft === true, `${label}: draft no open ${JSON.stringify(inDraft)}`);
  const withSession = await callAction(base, "entrar", { usuario: "cris" });
  const sessionAsDraft = `rr_draft=${withSession.cookie.slice("rr_session=".length)}`;
  check((await localized("/en/chat", { cookie: sessionAsDraft })).draft === false, `${label}: sessão aceita como draft`);
  const draftAsSession = `rr_session=${draftCookie.slice("rr_draft=".length)}`;
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: draftAsSession })) === 401, `${label}: draft aceito como sessão`);
  b.ws.close();
  return { b };
}

const servers = [];
let browser;
try {
  execFileSync(binary, ["build", "--app", "."], { cwd: app, stdio: "inherit" });

  // 1. Os dois modos de HTTP, com 2 isolates.
  for (const [i, mode] of ["isolates", "shared"].entries()) {
    const port = String(Number(portBase) + i);
    const base = `http://127.0.0.1:${port}`;
    const server = start(["start", "--dist", "dist", "--port", port, "--workers", "2", "--insecure-cookies", "--http", mode], {
      OXACT_SECRET: SECRET_A,
    });
    servers.push(server);
    check(await waitUp(`${base}/api/eu`), `${mode}: não subiu`);
    const startedAt = Date.now();
    await websocketChecks(base, mode);

    // Navegador: hidrata, abre o WebSocket e recebe o eco.
    browser ??= await launch(chrome);
    await browser.navigate(`${base}/`);
    let seen = "";
    for (let t = 0; t < 80 && !seen.includes("do navegador"); t++) {
      await sleep(100);
      seen = (await browser.evaluate("document.getElementById('log')?.textContent ?? ''")) ?? "";
    }
    check(seen.includes('"eco":"do navegador"'), `${mode}: navegador: ${seen.slice(0, 200)}`);
    check(browser.violations.length === 0, `${mode}: CSP bloqueou: ${browser.violations.join(" | ")}`);

    // Cron: o tique roda a cada segundo; o lento (2,5 s) nunca se sobrepõe.
    const waited = Math.max(0, 5500 - (Date.now() - startedAt));
    await sleep(waited);
    const cron = await (await fetch(`${base}/api/cron`)).json();
    check(cron.tiques >= 4, `${mode}: tique rodou ${cron.tiques} vezes`);
    const runs = cron.lento;
    check(runs.length >= 1, `${mode}: lento não rodou`);
    for (let r = 1; r < runs.length; r++) {
      check(runs[r][0] >= runs[r - 1][1], `${mode}: lento sobrepôs ${JSON.stringify(runs)}`);
    }
    check(/cron: execução anterior ainda rodando; horário pulado/.test(server.log()), `${mode}: sem log de horário pulado`);
    // Depois de pedidos em draft e em outros locales: o cron não herdou nada.
    const context = (await (await fetch(`${base}/api/contexto`)).json()).contexto;
    check(context?.draft === false && context?.locale === "fora", `${mode}: o cron herdou contexto ${JSON.stringify(context)}`);

    // SIGTERM: WebSocket aberto recebe 1001 e o close do JS roda.
    const open = connect(`${base.replace("http", "ws")}/api/chat`, { headers: { origin: base } });
    await open.next();
    const stopping = server.stop();
    const closed = await Promise.race([open.closed, sleep(5000)]);
    check(closed?.code === 1001, `${mode}: SIGTERM sem 1001 ${JSON.stringify(closed)}`);
    await stopping;
    numbers.push(`${mode}: WebSocket ok; tiques do cron em ~5 s: ${cron.tiques}; execuções do lento: ${runs.length}`);
  }

  // 2. Rotação de chave: o cookie da chave A continua valendo com a B (A só
  //    verifica) e volta assinado pela B; sem a A, deixa de valer.
  const port = String(Number(portBase) + 2);
  const base = `http://127.0.0.1:${port}`;
  const args = ["start", "--dist", "dist", "--port", port, "--insecure-cookies"];
  let server = start(args, { OXACT_SECRET: SECRET_A, OXACT_CRON: "off" });
  await waitUp(`${base}/api/eu`);
  const login = await callAction(base, "entrar", { usuario: "ana" });
  const kidA = kidOf(login.cookie);
  await server.stop();

  server = start(args, { OXACT_SECRET: SECRET_B, OXACT_PREVIOUS_SECRETS: SECRET_A, OXACT_CRON: "off" });
  await waitUp(`${base}/api/eu`);
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: login.cookie })) === 101, "rotação: cookie antigo recusado");
  const resigned = (await fetch(`${base}/api/eu`, { headers: { cookie: login.cookie } })).headers
    .getSetCookie()
    .find((c) => c.startsWith("rr_session="));
  const kidB = kidOf(resigned);
  check(resigned && kidB !== kidA, `rotação: não assinou de novo (${kidA} → ${kidB})`);
  const fresh = resigned?.split(";")[0];
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: fresh })) === 101, "rotação: cookie novo recusado");
  await server.stop();

  server = start(args, { OXACT_SECRET: SECRET_B, OXACT_CRON: "off" });
  await waitUp(`${base}/api/eu`);
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: login.cookie })) === 401, "rotação: a chave A saiu e o cookie ainda vale");
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: fresh })) === 101, "rotação: o cookie re-assinado deixou de valer");
  await server.stop();

  // 3. Renovação deslizante: passou da metade da vida (4 s), volta renovado.
  server = start([...args, "--session-max-age", "4", "--session-sliding"], { OXACT_SECRET: SECRET_B, OXACT_CRON: "off" });
  await waitUp(`${base}/api/eu`);
  const short = await callAction(base, "entrar", { usuario: "ana" });
  const early = (await fetch(`${base}/api/eu`, { headers: { cookie: short.cookie } })).headers.getSetCookie();
  check(!early.some((c) => c.startsWith("rr_session=")), "deslizante: renovou cedo demais");
  await sleep(2600);
  const renewed = (await fetch(`${base}/api/eu`, { headers: { cookie: short.cookie } })).headers
    .getSetCookie()
    .find((c) => c.startsWith("rr_session="));
  check(renewed?.includes("Max-Age=4"), `deslizante: não renovou (${renewed})`);
  await sleep(1800);
  // O original expirou; o renovado vale.
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: short.cookie })) === 401, "deslizante: o original não expirou");
  check((await upgradeStatus(base, "/api/privado", { origin: base, cookie: renewed?.split(";")[0] })) === 101, "deslizante: o renovado não vale");
  await server.stop();

  // 4. Dev: o mesmo WebSocket, com o código vindo do Vite.
  const devPort = String(Number(portBase) + 3);
  const devBase = `http://127.0.0.1:${devPort}`;
  server = start(["dev", "--app", ".", "--port", devPort]);
  check(await waitUp(`${devBase}/api/eu`), "dev: não subiu");
  const dev = connect(`${devBase.replace("http", "ws")}/api/chat`, { headers: { origin: devBase } });
  check(await dev.opened, "dev: WebSocket não abriu");
  await dev.next(10_000);
  dev.ws.send("no dev");
  check(JSON.parse((await dev.next(10_000)) ?? "{}").eco === "no dev", "dev: eco");
  dev.ws.close();
  await server.stop();
} catch (error) {
  failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  browser?.close();
  for (const child of processes) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
}

for (const line of numbers) console.log(line);
if (failures.length) {
  console.error(`realtime: ${failures.length} falha(s)`);
  for (const failure of failures) console.error(` - ${failure}`);
  for (const server of servers) console.error(server.log().slice(-3000));
  process.exit(1);
}
rmSync(app, { recursive: true, force: true });
console.log(`realtime${rsc ? " (rsc)" : ""}: ok`);
