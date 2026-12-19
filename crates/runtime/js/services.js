// Process services reachable from server code: WebSocket connections and
// topics (kept in Rust) and session revocation. See services.rs.
// ASCII only: deno_core rejects extension code with non-ASCII characters.

import {
  op_rr_session_revoke_user,
  op_rr_ws_close,
  op_rr_ws_publish_binary,
  op_rr_ws_publish_text,
  op_rr_ws_send_binary,
  op_rr_ws_send_text,
  op_rr_ws_subscribe,
  op_rr_ws_subscribers,
  op_rr_ws_unsubscribe,
} from "ext:core/ops";

function bytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function send(conn, data) {
  if (typeof data === "string") return op_rr_ws_send_text(conn, data);
  const view = bytes(data);
  if (view) return op_rr_ws_send_binary(conn, view);
  return op_rr_ws_send_text(conn, JSON.stringify(data));
}

function publish(topic, data, except) {
  const skip = typeof except === "number" ? except : 0;
  if (typeof data === "string") return op_rr_ws_publish_text(String(topic), data, skip);
  const view = bytes(data);
  if (view) return op_rr_ws_publish_binary(String(topic), view, skip);
  return op_rr_ws_publish_text(String(topic), JSON.stringify(data), skip);
}

Object.defineProperty(globalThis, "__oxact_services", {
  value: Object.freeze({
    ws: Object.freeze({
      send,
      publish,
      close: (conn, code, reason) => op_rr_ws_close(conn, code ?? 1000, String(reason ?? "")),
      subscribe: (conn, topic) => op_rr_ws_subscribe(conn, String(topic)),
      unsubscribe: (conn, topic) => op_rr_ws_unsubscribe(conn, String(topic)),
      subscribers: (topic) => op_rr_ws_subscribers(String(topic)),
    }),
    sessions: Object.freeze({
      revokeUser: (user) => op_rr_session_revoke_user(String(user)),
    }),
  }),
  writable: false,
  enumerable: false,
  configurable: false,
});
