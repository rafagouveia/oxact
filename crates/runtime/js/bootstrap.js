// Isolate bootstrap: installs on the global scope only the Web APIs React
// needs for SSR, plus the minimal bridge to the Rust host.
// Nothing from `Deno.*` stays visible to application code (ADR-0003).
//
// ASCII only: deno_core rejects extension code with non-ASCII characters.

import { core, internals } from "ext:core/mod.js";
import {
  op_rr_after,
  op_rr_after_done,
  op_rr_chunk,
  op_rr_chunk_async,
  op_rr_cache_delete,
  op_rr_cache_get,
  op_rr_cache_load,
  op_rr_cache_revalidate,
  op_rr_cache_set,
  op_rr_db_begin,
  op_rr_db_dialect,
  op_rr_db_finish,
  op_rr_db_run,
  op_rr_end,
  op_rr_head,
  op_rr_password_hash,
  op_rr_password_verify,
  op_rr_upload_read,
  op_rr_reply,
  op_rr_respond,
  op_rr_text,
  op_rr_text_async,
  op_rr_trace_enabled,
  op_rr_trace_end,
  op_rr_trace_parent,
  op_rr_trace_render,
  op_rr_trace_start,
} from "ext:core/ops";
import { installIntlCache, setLazyIntl } from "ext:oxact_runtime/intl_cache.js";

const load = (specifier) => core.loadExtScript(specifier);

const domException = load("ext:deno_web/01_dom_exception.js");
const event = load("ext:deno_web/02_event.js");
const timers = load("ext:deno_web/02_timers.js");
const abortSignal = load("ext:deno_web/03_abort_signal.js");
const base64 = load("ext:deno_web/05_base64.js");
const streams = load("ext:deno_web/06_streams.js");
const encoding = load("ext:deno_web/08_text_encoding.js");
const url = load("ext:deno_web/00_url.js");
const structuredCloneMod = load("ext:deno_web/02_structured_clone.js");
const consoleMod = load("ext:deno_web/01_console.js");
const performanceMod = load("ext:deno_web/15_performance.js");
const file = load("ext:deno_web/09_file.js");
// deno_fetch reads Deno's OpenTelemetry hooks; with tracing off they are
// never called beyond these no-ops, so we skip the deno_telemetry extension.
internals.__telemetry ??= {
  TRACING_ENABLED: false,
  PROPAGATORS: [],
  DID_NOT_ENTER: Symbol("DID_NOT_ENTER"),
  builtinTracer() {
    throw new Error("tracing is disabled");
  },
  ContextManager: { active: () => undefined },
  enterSpan: () => undefined,
  exitSpan: () => undefined,
};
internals.__telemetryUtil ??= {
  updateSpanFromClientResponse: () => {},
  updateSpanFromError: () => {},
  updateSpanFromRequest: () => {},
};
const headers = load("ext:deno_fetch/20_headers.js");
const headersMod = headers;
const formData = load("ext:deno_fetch/21_formdata.js");
const request = load("ext:deno_fetch/23_request.js");
const requestMod = request;
const response = load("ext:deno_fetch/23_response.js");
const fetchMod = load("ext:deno_fetch/26_fetch.js");
const cryptoMod = load("ext:deno_crypto/00_crypto.js");

// Request scope: the id of the render (or invoke) the running code belongs
// to, kept in V8's native async context (it follows awaits, like the one
// behind AsyncLocalStorage, but nothing else is stored). Rust uses it to
// parent spans and to run after() once the response is out.
const { getAsyncContext, setAsyncContext } = core;
const SCOPE = Symbol("oxact.scope");
function enterScope(id) {
  const previous = getAsyncContext();
  setAsyncContext({ __proto__: null, [SCOPE]: id });
  return previous;
}
function currentScope() {
  const context = getAsyncContext();
  return context ? context[SCOPE] : undefined;
}

// Spans (OpenTelemetry) are created and closed by Rust. With telemetry off
// the wrappers below cost one fast op call and nothing else.
const SPAN_DB = 1;
const SPAN_CACHE = 2;
const SPAN_FETCH = 3;
function traceStart(kind, a, b) {
  if (!op_rr_trace_enabled()) return 0;
  const scope = currentScope();
  if (scope === undefined) return 0;
  return op_rr_trace_start((scope + 1) >>> 0, kind, String(a), String(b));
}
function errorName(error) {
  if (error && typeof error === "object") {
    return `${error.name ?? "Error"}: ${error.message ?? ""}`;
  }
  return String(error);
}

// fetch() goes through the Rust network allowlist (ADR-0007). Turn the
// permission error into a message that says how to allow the host.
async function fetch(input, init) {
  const span = traceStart(
    SPAN_FETCH,
    String(init?.method ?? input?.method ?? "GET").toUpperCase(),
    typeof input === "string" ? input : (input?.url ?? input?.href ?? String(input)),
  );
  if (span === 0) return untracedFetch(input, init);
  // W3C trace context for the downstream service.
  const traceparent = op_rr_trace_parent(span);
  if (traceparent) {
    const headers = new headersMod.Headers(
      init?.headers ?? (input instanceof requestMod.Request ? input.headers : undefined),
    );
    if (!headers.has("traceparent")) headers.set("traceparent", traceparent);
    init = { ...init, headers };
  }
  try {
    const response = await untracedFetch(input, init);
    op_rr_trace_end(span, response.status, "");
    return response;
  } catch (error) {
    op_rr_trace_end(span, -1, errorName(error));
    throw error;
  }
}

async function untracedFetch(input, init) {
  try {
    return await fetchMod.fetch(input, init);
  } catch (error) {
    if (error?.name === "NotCapable" || error?.name === "PermissionDenied") {
      const target = typeof input === "string" ? input : input?.url ?? String(input);
      throw new TypeError(
        `fetch blocked by oxact: ${target} is not in the network allowlist ` +
          "(use --allow-net or OXACT_ALLOW_NET)",
        { cause: error },
      );
    }
    throw error;
  }
}

function define(name, value) {
  Object.defineProperty(globalThis, name, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

const globals = {
  DOMException: domException.DOMException,
  Event: event.Event,
  EventTarget: event.EventTarget,
  CustomEvent: event.CustomEvent,
  AbortController: abortSignal.AbortController,
  AbortSignal: abortSignal.AbortSignal,
  atob: base64.atob,
  btoa: base64.btoa,
  ReadableStream: streams.ReadableStream,
  ReadableStreamDefaultReader: streams.ReadableStreamDefaultReader,
  ReadableByteStreamController: streams.ReadableByteStreamController,
  ReadableStreamBYOBReader: streams.ReadableStreamBYOBReader,
  WritableStream: streams.WritableStream,
  TransformStream: streams.TransformStream,
  ByteLengthQueuingStrategy: streams.ByteLengthQueuingStrategy,
  CountQueuingStrategy: streams.CountQueuingStrategy,
  TextEncoder: encoding.TextEncoder,
  TextDecoder: encoding.TextDecoder,
  TextEncoderStream: encoding.TextEncoderStream,
  TextDecoderStream: encoding.TextDecoderStream,
  URL: url.URL,
  URLSearchParams: url.URLSearchParams,
  setTimeout: timers.setTimeout,
  clearTimeout: timers.clearTimeout,
  setInterval: timers.setInterval,
  clearInterval: timers.clearInterval,
  structuredClone: structuredCloneMod.structuredClone,
  performance: performanceMod.performance,
  Blob: file.Blob,
  File: file.File,
  Headers: headers.Headers,
  Request: request.Request,
  Response: response.Response,
  FormData: formData.FormData,
  fetch,
  Crypto: cryptoMod.Crypto,
  CryptoKey: cryptoMod.CryptoKey,
  SubtleCrypto: cryptoMod.SubtleCrypto,
  console: new consoleMod.Console((message, level) =>
    core.print(message, level > 1)
  ),
};

for (const [name, value] of Object.entries(globals)) {
  define(name, value);
}

// setImmediate semantics for React's streaming renderer, which schedules its
// work with it. Exposed only on the host bridge, never as a global: libraries
// treat a global setImmediate as a sign of Node (ADR-0007).
// Uses deno_core's native immediate queue (the event loop's check phase), not
// a zero-delay timer: a timer waits for the next millisecond tick, which made
// every render take >= 1 ms of wall time and piled renders up in the isolate.
const { queueImmediate, immediateRefCount, kRefed } = core;
// The async context of whoever scheduled it travels along: React renders in
// immediates, and code running there must see its own request scope.
function setImmediate(fn, ...args) {
  const context = getAsyncContext();
  const immediate = {
    _onImmediate() {
      const previous = getAsyncContext();
      setAsyncContext(context);
      try {
        fn(...args);
      } catch (error) {
        // Same as an uncaught exception in a timer: report, keep going.
        queueMicrotask(() => {
          throw error;
        });
      } finally {
        setAsyncContext(previous);
      }
    },
    _argv: undefined,
    _destroyed: false,
    _idleNext: null,
    _idlePrev: null,
    asyncId: 0,
    triggerAsyncId: 0,
    [kRefed]: true,
  };
  immediateRefCount(true);
  queueImmediate(immediate);
  return immediate;
}
function clearImmediate(immediate) {
  if (immediate && typeof immediate === "object") core.clearImmediate(immediate);
}

// The crypto singleton is a cppgc object: create it on first use, at runtime,
// never while building the V8 snapshot.
Object.defineProperty(globalThis, "crypto", {
  get() {
    return cryptoMod.crypto;
  },
  enumerable: false,
  configurable: true,
});

installIntlCache();
// Rust calls this around the evaluation of the bundle for the V8 snapshot.
define("__oxact_lazy_intl", setLazyIntl);

// Host bridge, frozen so application code cannot replace it.
//
//   const signal = host.begin(id);        // aborts on disconnect or timeout
//   host.head(id, 404, [["cache-control", "no-store"]]);  // before any chunk
//   if (!(await host.chunk(id, bytesOrText))) { /* client gone: stop rendering */ }
//   host.end(id, error?);
const aborts = new Map();
// after() callbacks per request scope, until Rust says the response is out.
const afterTasks = new Map();

// Abort signal of one render: the part of AbortSignal the framework uses
// (aborted, reason, "abort" listeners). A real AbortController (EventTarget,
// webidl) per request showed up in the profile; this is a plain object.
class RenderSignal {
  aborted = false;
  reason = undefined;
  #listeners = null;
  addEventListener(type, listener) {
    if (type !== "abort" || typeof listener !== "function") return;
    (this.#listeners ??= []).push(listener);
  }
  removeEventListener(type, listener) {
    const list = this.#listeners;
    const index = list ? list.indexOf(listener) : -1;
    if (index >= 0) list.splice(index, 1);
  }
  abort(reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    const list = this.#listeners;
    this.#listeners = null;
    if (!list) return;
    const event = { type: "abort", target: this };
    for (const listener of list) {
      try {
        listener.call(this, event);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }
}

define(
  "__oxact_host",
  Object.freeze({
    // The signal aborts only while the render is running: Rust checks for
    // disconnected clients and expired renders and calls __oxact_abort.
    begin(id) {
      const signal = new RenderSignal();
      aborts.set(id, signal);
      return signal;
    },
    head(id, status, headers = []) {
      // Flat "name\nvalue\n..." string: much cheaper to cross into Rust than
      // an array of pairs. A line break inside a name or value would shift
      // the pairs, so it is rejected here (Rust re-checks CR).
      let flat = "";
      for (let i = 0; i < headers.length; i++) {
        const name = String(headers[i][0]);
        const value = String(headers[i][1]);
        if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
          throw new TypeError("invalid header value");
        }
        flat += i === 0 ? `${name}\n${value}` : `\n${name}\n${value}`;
      }
      op_rr_head(id, status, flat);
    },
    // Route handlers: any safe header (Rust denies transport and internal
    // ones) plus cookies as JSON, turned into Set-Cookie by Rust.
    respond(id, status, headers = [], cookies = "") {
      let flat = "";
      for (let i = 0; i < headers.length; i++) {
        const name = String(headers[i][0]);
        const value = String(headers[i][1]);
        if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
          throw new TypeError("invalid header value");
        }
        flat += i === 0 ? `${name}\n${value}` : `\n${name}\n${value}`;
      }
      op_rr_respond(id, status, flat, String(cookies ?? ""));
    },
    // Bytes or text (HTML from React arrives as strings, ADR-0011).
    chunk(id, data) {
      if (typeof data === "string") {
        const status = op_rr_text(id, data);
        if (status === 0) return true;
        if (status === 2) return false;
        return op_rr_text_async(id, data); // buffer full: wait for the client
      }
      const status = op_rr_chunk(id, data);
      if (status === 0) return true;
      if (status === 2) return false;
      return op_rr_chunk_async(id, data); // buffer full: wait for the client
    },
    setImmediate,
    clearImmediate,
    reply(id, value) {
      op_rr_reply(id, JSON.stringify(value ?? null));
    },
    end(id, error) {
      aborts.delete(id);
      op_rr_end(id, error ? String(error) : "");
    },
    // Database (ADR-0007): pool, TLS and credentials stay in Rust.
    db: Object.freeze({
      // Params and rows cross as JSON text (see op_rr_db_run).
      run: async (sql, params, mode, tx) => {
        const text = String(sql);
        const span = traceStart(SPAN_DB, text, mode);
        try {
          const rows = JSON.parse(
            await op_rr_db_run(text, JSON.stringify(params ?? []), mode, tx ?? null),
          );
          if (span !== 0) op_rr_trace_end(span, -1, "");
          return rows;
        } catch (error) {
          if (span !== 0) op_rr_trace_end(span, -1, errorName(error));
          throw error;
        }
      },
      begin: () => op_rr_db_begin(),
      finish: (tx, commit) => op_rr_db_finish(tx, Boolean(commit)),
      dialect: () => op_rr_db_dialect(),
    }),
    // Cache shared by every isolate (and by the HTTP server for ISR pages).
    cache: Object.freeze({
      get: (key) => {
        const span = traceStart(SPAN_CACHE, "get", key);
        const value = op_rr_cache_get(String(key));
        if (span !== 0) op_rr_trace_end(span, value === null ? 0 : 1, "");
        return value;
      },
      // Memory first, then the shared store (Redis, disk) if there is one.
      load: async (key) => {
        const span = traceStart(SPAN_CACHE, "load", key);
        const value = await op_rr_cache_load(String(key));
        if (span !== 0) op_rr_trace_end(span, value === null ? 0 : 1, "");
        return value;
      },
      set: (key, json, ttlSecs, tags) => {
        const span = traceStart(SPAN_CACHE, "set", key);
        op_rr_cache_set(String(key), json, ttlSecs, tags ?? []);
        if (span !== 0) op_rr_trace_end(span, -1, "");
      },
      delete: (key) => {
        const span = traceStart(SPAN_CACHE, "delete", key);
        op_rr_cache_delete(String(key));
        if (span !== 0) op_rr_trace_end(span, -1, "");
      },
      revalidate: (tags, paths) => {
        const span = traceStart(SPAN_CACHE, "revalidate", [...(tags ?? []), ...(paths ?? [])].join(","));
        op_rr_cache_revalidate(tags ?? [], paths ?? []);
        if (span !== 0) op_rr_trace_end(span, -1, "");
      },
    }),
    // Names the render span of the current request (e.g. "rsc": Flight and
    // HTML in RSC mode). With telemetry off, one fast op call.
    traceRender(kind) {
      if (!op_rr_trace_enabled()) return;
      const scope = currentScope();
      if (scope !== undefined) op_rr_trace_render((scope + 1) >>> 0, String(kind));
    },
    // Runs fn inside the scope of request `id` (dev runner).
    withScope(id, fn) {
      const previous = enterScope(id);
      try {
        return fn();
      } finally {
        setAsyncContext(previous);
      }
    },
    // after(fn): runs fn once the response of the current request has been
    // fully sent. Rust decides when, and enforces the time budget.
    after(task) {
      if (typeof task !== "function" && typeof task?.then !== "function") {
        throw new TypeError("after() expects a function or a promise");
      }
      const scope = currentScope();
      if (scope === undefined) {
        throw new Error("after() only works on the server, during a request");
      }
      let list = afterTasks.get(scope);
      if (!list) {
        list = [];
        afterTasks.set(scope, list);
        op_rr_after(scope);
      }
      // A promise already running: mark it handled now, so a rejection
      // before the batch runs is not reported as unhandled.
      if (typeof task !== "function") Promise.resolve(task).catch(() => {});
      list.push({ task, context: getAsyncContext() });
    },
    // Async context that follows awaits (the base of AsyncLocalStorage).
    asyncContext: Object.freeze({
      Variable: core.AsyncVariable,
      restore: core.setAsyncContext,
    }),
    // Native ops (ADR-0007): Argon2id runs in Rust, off the event loop.
    passwords: Object.freeze({
      hash: (password) => op_rr_password_hash(String(password)),
      verify: (password, hash) => op_rr_password_verify(String(password), String(hash)),
    }),
    // Files uploaded to an action: read on demand, by token, from Rust.
    uploads: Object.freeze({
      read: (token, offset, length) => op_rr_upload_read(String(token), offset, length),
    }),
  }),
);

define("__oxact_abort", (id, timedOut) => {
  const signal = aborts.get(id);
  aborts.delete(id);
  signal?.abort(
    timedOut
      ? new DOMException("render timed out", "TimeoutError")
      : new DOMException("client disconnected", "AbortError"),
  );
});

// A forgotten promise in application code must not fail every render running
// on this isolate: log it and mark it as handled.
core.setUnhandledPromiseRejectionHandler((_promise, reason) => {
  globalThis.console.error("unhandled promise rejection:", reason);
  return true;
});

// Entry point called by Rust for every request. Production delegates to the
// handler registered by defineServer(); dev mode replaces this function.
// Inputs arrive as JSON text: serde_json::Value through serde_v8 breaks when a
// dependency enables serde_json's arbitrary_precision (numbers become objects).
// Runs the immediates queued so far (React schedules one per render, which
// keeps the whole request reachable until it runs). Called by Rust right after
// each render's microtasks, so a busy isolate does not pile them up between
// event loop turns.
define("__oxact_run_immediates", () => {
  if (core.immediateQueue.head !== null) core.runImmediates();
});
// Body (route handlers) and request headers come as separate arguments:
// headers stay a raw "name\nvalue" string until someone calls headers().
define("__oxact_render", (id, input, body, headers) => {
  const parsed = JSON.parse(input);
  if (headers !== undefined) parsed.headers = headers;
  const previous = enterScope(id);
  try {
    return globalThis.__oxact_handler(id, parsed, body);
  } finally {
    setAsyncContext(previous);
  }
});
define("__oxact_invoke", (id, name, payload) => {
  const handler = globalThis.__oxact_invoke_handler;
  if (typeof handler !== "function") {
    op_rr_end(id, `no invoke handler registered (called ${name})`);
    return;
  }
  const previous = enterScope(id);
  try {
    return handler(id, name, JSON.parse(payload));
  } finally {
    setAsyncContext(previous);
  }
});

// Rust calls this once the response of request `scope` is out. Each task
// runs in the async context it was registered in (headers() and cookies()
// keep working in route handlers and actions); failures are reported to Rust
// (log and span) in one string.
define("__oxact_run_after", (scope, run) => {
  const list = afterTasks.get(scope);
  afterTasks.delete(scope);
  if (!list) {
    op_rr_after_done(run, "");
    return;
  }
  const previous = getAsyncContext();
  const pending = list.map(({ task, context }) => {
    setAsyncContext(context);
    try {
      return Promise.resolve(typeof task === "function" ? task() : task);
    } catch (error) {
      return Promise.reject(error);
    } finally {
      setAsyncContext(previous);
    }
  });
  Promise.allSettled(pending).then((results) => {
    const errors = [];
    for (const result of results) {
      if (result.status === "rejected") {
        const reason = result.reason;
        errors.push(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason));
      }
    }
    op_rr_after_done(run, errors.join("\n"));
  });
});
// Over budget: forget the tasks of this scope (their promises may still
// settle, but nothing waits for them).
define("__oxact_after_abort", (scope) => {
  afterTasks.delete(scope);
});

// deno_core internals (globalThis.Deno, __bootstrap) are removed by the Rust
// side right after the isolate is created or restored, before any application
// code runs. They must still exist when a V8 snapshot is taken.
