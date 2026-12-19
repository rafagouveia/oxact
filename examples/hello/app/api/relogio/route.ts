// Server-Sent Events: a resposta sai em pedaços, conforme o stream escreve.
export const maxDuration = 60;

export function GET(request: Request) {
  const encoder = new TextEncoder();
  const total = Number(new URL(request.url).searchParams.get("n") ?? 3);
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let enviados = 0;
      timer = setInterval(() => {
        enviados += 1;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ tick: enviados })}\n\n`));
        if (enviados >= total) {
          clearInterval(timer);
          controller.close();
        }
      }, 100);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}
