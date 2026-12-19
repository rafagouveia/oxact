// WebSocket nativo (Fase 15): `export const WEBSOCKET = defineWebSocket({...})`
// num `route.ts`. O Rust guarda as conexões, os tópicos e o `ws.data`; este
// módulo só roda nos eventos (open, message, close), chamado pelo Rust
// (`oxact:ws`), depois do portão de segurança (origem, policy da rota,
// rate limit, tamanho de frame).

import { matchRoute, type Params, type RouteTable, type ServerModule, type SessionView } from "@oxact/router";
import { createRequestContext, runWithRequest } from "./headers";

/** Limites do WebSocket, aplicados no Rust. */
export interface WebSocketOptions {
  /** Bytes de uma mensagem (e de um frame). Padrão: 64 KiB. Acima: close 1009. */
  maxPayload?: number;
  /** Segundos sem nada do cliente (nem pong) até fechar. Padrão: 120. */
  idleTimeout?: number;
  /** Mensagens por conexão. Padrão: 100 por segundo. Acima: close 1008. `false` desliga. */
  messageRateLimit?: { max: number; perSeconds: number } | false;
  /** Conexões abertas por IP nesta rota. Padrão: 128. */
  maxConnectionsPerIp?: number;
  /** Conexões abertas nesta rota, no processo. Padrão: 10 000. */
  maxConnections?: number;
  /** Prazo de cada evento (open, message, close), em segundos. Padrão: 10. */
  timeout?: number;
  /** Origens aceitas além da própria (`https://app.exemplo.com`; `"*"` libera todas). */
  origins?: string[];
  /** Subprotocolos aceitos (`Sec-WebSocket-Protocol`), na ordem de preferência. */
  protocols?: string[];
  /** Bytes na fila de saída de uma conexão; acima disso ela fecha com 1013. Padrão: 1 MiB. */
  backpressureLimit?: number;
}

/** Uma conexão, vista de um evento. Vale só durante o evento (e o que ele aguarda). */
export interface ServerWebSocket<D = unknown> {
  /** Identificador da conexão no processo. */
  readonly id: number;
  readonly url: URL;
  readonly params: Params;
  /** Sessão de quando a conexão abriu. Revogada ou expirada, o Rust fecha a conexão (1008). */
  readonly session: SessionView | null;
  /** Subprotocolo escolhido, ou `""`. */
  readonly protocol: string;
  /** Estado da conexão, guardado no Rust entre os eventos (JSON, até 64 KiB). */
  data: D;
  /** `false`: a conexão já fechou ou a fila de saída estourou (ela fecha com 1013). */
  send(data: string | ArrayBuffer | ArrayBufferView | object): boolean;
  close(code?: number, reason?: string): void;
  subscribe(topic: string): boolean;
  unsubscribe(topic: string): boolean;
  /** Para os outros inscritos em `topic` (não para esta conexão). Devolve quantos receberam. */
  publish(topic: string, data: string | ArrayBuffer | ArrayBufferView | object): number;
}

export interface WebSocketHandlers<D = unknown> extends WebSocketOptions {
  open?(ws: ServerWebSocket<D>): void | Promise<void>;
  message?(ws: ServerWebSocket<D>, message: string | Uint8Array): void | Promise<void>;
  close?(ws: ServerWebSocket<D>, code: number, reason: string): void | Promise<void>;
  /**
   * Um `open` ou `message` lançou. Sem `error` (ou se ele lançar também), o
   * Rust fecha a conexão com 1011.
   */
  error?(ws: ServerWebSocket<D>, error: unknown): void | Promise<void>;
}

/** Só para os tipos: `export const WEBSOCKET = defineWebSocket<{ nome: string }>({...})`. */
export function defineWebSocket<D = unknown>(handlers: WebSocketHandlers<D>): WebSocketHandlers<D> {
  return handlers;
}

type Data = string | ArrayBuffer | ArrayBufferView | object;

interface WsServices {
  send(conn: number, data: Data): boolean;
  publish(topic: string, data: Data, except?: number): number;
  close(conn: number, code?: number, reason?: string): void;
  subscribe(conn: number, topic: string): boolean;
  unsubscribe(conn: number, topic: string): boolean;
  subscribers(topic: string): number;
}

interface Services {
  ws: WsServices;
  sessions: { revokeUser(user: string): boolean };
}

function services(): Services | undefined {
  return (globalThis as unknown as { __oxact_services?: Services }).__oxact_services;
}

/** Para todos os inscritos em `topic`, de qualquer lugar do servidor (route handler, action, cron). */
export function publish(topic: string, data: Data): number {
  return services()?.ws.publish(topic, data) ?? 0;
}

/** Quantas conexões estão inscritas em `topic` (neste processo). */
export function subscribers(topic: string): number {
  return services()?.ws.subscribers(topic) ?? 0;
}

/**
 * Revoga todas as sessões abertas de `user` (de qualquer lugar do servidor).
 * Nas actions, prefira `session.revokeAll()`, que também apaga o cookie de
 * quem chamou.
 */
export function revokeAllSessions(user: string): boolean {
  if (typeof user !== "string" || user.length === 0) throw new TypeError("revokeAllSessions: usuário inválido");
  return services()?.sessions.revokeUser(user) ?? false;
}

const OPTION_KEYS = [
  "maxPayload",
  "idleTimeout",
  "maxConnectionsPerIp",
  "maxConnections",
  "timeout",
  "origins",
  "protocols",
  "backpressureLimit",
] as const;

/** As opções que o Rust aplica (manifest de rotas). */
export function websocketManifest(handlers: WebSocketHandlers): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of OPTION_KEYS) {
    if (handlers[key] !== undefined) out[key] = handlers[key];
  }
  if (handlers.messageRateLimit === false) out.messageRateLimit = null;
  else if (handlers.messageRateLimit) out.messageRateLimit = handlers.messageRateLimit;
  return out;
}

/** Um evento, como o Rust manda (`ws.rs`). */
export interface WebSocketEvent {
  event: "open" | "message" | "close";
  id: number;
  url: string;
  session: SessionView | null;
  protocol: string | null;
  data: unknown;
  headers?: string;
  text?: string;
  /** Base64. */
  binary?: string;
  code?: number;
  reason?: string;
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toJson(value: unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function createSocket(event: WebSocketEvent, url: URL, params: Params): ServerWebSocket {
  const ws = services()?.ws;
  const id = event.id;
  return {
    id,
    url,
    params,
    session: event.session,
    protocol: event.protocol ?? "",
    data: event.data ?? undefined,
    send: (data) => ws?.send(id, data) ?? false,
    close: (code, reason) => ws?.close(id, code, reason),
    subscribe: (topic) => ws?.subscribe(id, topic) ?? false,
    unsubscribe: (topic) => ws?.unsubscribe(id, topic) ?? false,
    publish: (topic, data) => ws?.publish(topic, data, id) ?? 0,
  };
}

/** Roda um evento. `ok: false` faz o Rust fechar a conexão com 1011. */
export async function runWebSocketEvent(
  table: RouteTable<ServerModule>,
  event: WebSocketEvent,
): Promise<{ ok: boolean; data: unknown }> {
  const url = new URL(event.url, "http://localhost");
  const match = matchRoute(table.routes, url.pathname);
  const handlers = (match?.route.handler as { WEBSOCKET?: WebSocketHandlers } | undefined)?.WEBSOCKET;
  if (!match || !handlers) {
    // A rota sumiu (dev: o arquivo mudou) ou deixou de exportar WEBSOCKET.
    return { ok: event.event === "close", data: toJson(event.data) };
  }
  const ws = createSocket(event, url, match.params);
  const run = async () => {
    if (event.event === "open") await handlers.open?.(ws);
    else if (event.event === "message") {
      await handlers.message?.(ws, event.binary !== undefined ? decodeBase64(event.binary) : (event.text ?? ""));
    } else await handlers.close?.(ws, event.code ?? 1005, event.reason ?? "");
  };
  try {
    // headers()/cookies() valem no open (os da requisição de upgrade).
    if (event.event === "open") await runWithRequest(createRequestContext(event.headers, false), run);
    else await run();
    return { ok: true, data: toJson(ws.data) };
  } catch (error) {
    if (handlers.error && event.event !== "close") {
      try {
        await handlers.error(ws, error);
        return { ok: true, data: toJson(ws.data) };
      } catch (again) {
        console.error(`WebSocket ${match.route.path}: error lançou:`, again);
      }
    } else {
      console.error(`WebSocket ${match.route.path}: ${event.event} falhou:`, error);
    }
    return { ok: false, data: toJson(ws.data) };
  }
}
