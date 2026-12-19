// Só para /assets/video/*: o serviço de arquivos estáticos responde 200 com o
// arquivo inteiro mesmo quando o navegador pede um trecho (Range), e sem 206 o
// player não consegue avançar ou retroceder. Aqui o trecho pedido é recortado.
export default {
  async fetch(req, env) {
    const res = await env.ASSETS.fetch(req);
    const range = req.headers.get("range");
    const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || res.status !== 200) {
      const h = new Headers(res.headers);
      h.set("accept-ranges", "bytes");
      return new Response(res.body, { status: res.status, headers: h });
    }
    const corpo = await res.arrayBuffer();
    const tam = corpo.byteLength;
    let ini, fim;
    if (m[1] === "") { ini = Math.max(0, tam - Number(m[2])); fim = tam - 1; }
    else { ini = Number(m[1]); fim = m[2] ? Math.min(Number(m[2]), tam - 1) : tam - 1; }
    if (ini > fim || ini >= tam) return new Response(null, { status: 416, headers: { "content-range": `bytes */${tam}` } });
    const h = new Headers(res.headers);
    h.set("accept-ranges", "bytes");
    h.set("content-range", `bytes ${ini}-${fim}/${tam}`);
    h.set("content-length", String(fim - ini + 1));
    h.delete("content-encoding");
    return new Response(corpo.slice(ini, fim + 1), { status: 206, headers: h });
  },
};
