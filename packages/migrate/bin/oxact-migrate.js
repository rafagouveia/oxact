#!/usr/bin/env node
// `npx oxact migrate <pasta-next>` (ou `npx @oxact/migrate <pasta>`).
// No monorepo (ou com `link:`) roda o TS de src/; publicado, o JS de dist/.
import { existsSync } from "node:fs";

const src = new URL("../src/cli.ts", import.meta.url);
const { main } = await import(existsSync(src) ? src.href : new URL("../dist/cli.js", import.meta.url).href);
process.exitCode = await main(process.argv.slice(2));
