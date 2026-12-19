import { createServer } from "node:http";
import { renderToPipeableStream } from "react-dom/server";
import { Document, pageFor } from "./document";

const port = Number(process.env.PORT ?? 3000);

createServer((req, res) => {
  const page = pageFor(req.url ?? "/");
  if (!page) {
    res.writeHead(404).end();
    return;
  }
  const stream = renderToPipeableStream(<Document>{page}</Document>, {
    onShellReady() {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      stream.pipe(res);
    },
    onShellError() {
      res.writeHead(500).end();
    },
  });
}).listen(port, "127.0.0.1");
