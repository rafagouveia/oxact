---
titulo: Agents (MCP)
descricao: The npm run dev MCP server for Claude Code, Cursor and other agents, and the AGENTS.md with the framework conventions.
---

On this page you will connect a coding agent to `npm run dev`, so it can look up routes, errors with stacks, logs and the cache instead of guessing.

## The endpoint

With `npm run dev` running, `http://localhost:3000/_oxact/mcp` is an [MCP](https://modelcontextprotocol.io) server over the Streamable HTTP transport. The terminal says so on startup:

```text
INFO MCP para agentes em http://127.0.0.1:3000/_oxact/mcp (só localhost)
```

- It only exists in `npm run dev`. In production the URL is a 404.
- It only answers the machine itself: the connection IP must be loopback, and so must the `Host` and `Origin` headers (a page from another site cannot call it, not even through DNS rebinding).
- Responses are `application/json`, with no server stream (`GET` is a 405).

## Tools

| Tool | What it returns |
|---|---|
| `list_routes` | The routes in `app/`: path, kind (page, route handler, metadata file), files, policies, `cache` (ISR and SSG), loader, `generateStaticParams`, `dynamicParams`, hydration |
| `get_errors` | The latest errors: SSR ones, with the stack mapped through Vite's source maps (`app/quebra/page.tsx:2:9`), and browser ones |
| `get_logs` | The latest lines from the terminal (Rust), the server `console` and the browser `console`. Filters: `source`, `level`, `contains`, `limit` |
| `get_cache_stats` | Entries and bytes in the shared cache. In dev, ISR and `<Cached>` are off |
| `get_render_times` | For each path served: count, average, max, last status and cache state (time to headers) |
| `get_config` | The evaluated `oxact.config.ts` (the JSON Rust applies) and the HTTP options |
| `get_build_report` | The last `npm run build`: sizes, times, prerendered pages and the weight of each route |

The browser console reaches the server through a script the Vite plugin adds only in dev: `console.error`, `console.warn`, uncaught errors and rejected promises.

## Claude Code

An app created with `create-oxact` already ships a `.mcp.json`, and Claude Code asks you to approve the server the first time. To register it by hand:

```bash
$ claude mcp add --transport http oxact "http://localhost:3000/_oxact/mcp"
```

## Cursor

In `.cursor/mcp.json`, at the project root:

```json .cursor/mcp.json
{
  "mcpServers": {
    "oxact": { "url": "http://localhost:3000/_oxact/mcp" }
  }
}
```

## Other clients

- **VS Code** (Copilot): `.vscode/mcp.json` with `{ "servers": { "oxact": { "type": "http", "url": "http://localhost:3000/_oxact/mcp" } } }`.
- **Any client with Streamable HTTP**: the URL above, no authentication.
- **stdio-only clients**: use a bridge such as `mcp-remote` (`npx mcp-remote "http://localhost:3000/_oxact/mcp"`).

Change the port if dev runs with `--port`.

## AGENTS.md

`create-oxact` generates an `AGENTS.md` with the framework conventions: file-based routes, `page.server.ts`, actions with a mandatory policy, forms, uploads, session, cache, typed routes and what does not exist on the server (Node APIs). Agents that read `AGENTS.md` (Claude Code, Cursor, Codex and others) follow those rules without having to discover them in the code.
