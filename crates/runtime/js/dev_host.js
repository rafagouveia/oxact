// Dev-only bridge from the isolate to the Vite dev server.
// ASCII only: deno_core rejects extension code with non-ASCII characters.

import { op_rr_dev_invoke, op_rr_dev_log } from "ext:core/ops";

Object.defineProperty(globalThis, "__oxact_dev_host", {
  value: Object.freeze({
    invoke(body) {
      return op_rr_dev_invoke(body);
    },
  }),
  writable: false,
  enumerable: false,
  configurable: false,
});

// Console of the dev isolate: also sent to Rust (tracing), where the dev MCP
// keeps the last lines and errors with their stacks. The terminal output does
// not change.
function format(value) {
  if (value instanceof Error) return value.stack ?? String(value);
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
const LEVELS = { debug: 0, log: 1, info: 1, warn: 2, error: 3 };
for (const [name, level] of Object.entries(LEVELS)) {
  const original = globalThis.console[name];
  if (typeof original !== "function") continue;
  globalThis.console[name] = function (...args) {
    original.apply(this, args);
    try {
      op_rr_dev_log(level, args.map(format).join(" "));
    } catch {
      // Never break the app because of the log.
    }
  };
}
