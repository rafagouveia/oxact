// after() numa página RSC (examples/rsc, rota /depois): o loader e o Server
// Component agendam trabalho; depois da resposta, o route handler /api/depois
// mostra que os dois rodaram. Vale para o HTML e para o Flight da navegação.
// Uso: node tests/smoke/after.mjs <url-base>
const base = process.argv[2] ?? "http://127.0.0.1:3000";

async function check(label, id, request) {
  const response = await request();
  if (response.status !== 200) throw new Error(`${label}: status ${response.status}`);
  await response.arrayBuffer();
  const deadline = Date.now() + 5000;
  let last;
  while (Date.now() < deadline) {
    last = await (await fetch(`${base}/api/depois?id=${id}`)).json();
    if (last.loader && last.render) {
      console.log(`OK: after() no ${label} (loader e Server Component)`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label}: after() não rodou: ${JSON.stringify(last)}`);
}

const html = `h${Date.now()}`;
await check("HTML", html, () => fetch(`${base}/depois?id=${html}`));
const flight = `f${Date.now()}`;
await check("Flight", flight, () =>
  fetch(`${base}/_oxact/rsc/depois?id=${flight}`, { headers: { "x-oxact-rsc": "1" } }),
);
