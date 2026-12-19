---
titulo: Get started
descricao: Build a React application, migrate a Next.js route or measure what reaches the browser.
---

Write pages in React and TypeScript. A Rust executable renders them with V8 and handles HTTP, sessions and caching. You need Rust to compile the CLI from the clone. The production binary can run without Node.

## Choose a path

:::cartoes
- [Create an app](instalacao) Prepare the local CLI and open your first page.
- [Migrate from Next.js](migrar-do-next) Inspect the diff before generating an App Router copy.
- [Follow the tutorial](tutorial) Read and write tasks with SQLite.
- [Measure delivery](benchmarks) Compare latency, memory and JS in separate scenarios.
:::

## From route to browser

| File | Responsibility |
|---|---|
| `app/page.tsx` | Render the page in React. |
| `app/page.server.ts` | Load data on the server and set a caching policy where appropriate. |
| `app/actions.ts` | Declare mutations with `"use server"`, validation and access policies. |

SSR is the default. A read-only page can ship without hydration JavaScript. To use [Server Components](rsc), enable `rsc: true` across the app. Measure both modes on your route with the [build report](so-o-necessario).

<div data-widget="ciclo"></div>

## Before deployment

- Check [libraries](compatibilidade) that require Node. Use the [database API](dados) on the server in place of JS drivers like `pg`.
- Define an [access policy](seguranca) for each action. Test two accounts and check the HTML after logout. Keep personal data out of [shared caches](cache).
- Test keyboard navigation and focus in the browser. Then build the [executable](deploy) and check memory limits under a representative load.
