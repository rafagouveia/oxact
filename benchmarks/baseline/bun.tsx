import { renderToReadableStream } from "react-dom/server";
import { Document, pageFor } from "./document";

const port = Number(process.env.PORT ?? 3000);

// `reusePort` deixa N processos Bun dividirem a mesma porta (multi-core).
Bun.serve({
  port,
  hostname: "127.0.0.1",
  reusePort: true,
  async fetch(req) {
    const page = pageFor(new URL(req.url).pathname);
    if (!page) return new Response(null, { status: 404 });
    const stream = await renderToReadableStream(<Document>{page}</Document>);
    return new Response(stream, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
});
