// Anexado ao fim do renderizador de servidor do React (react-dom/server.bun,
// ADR-0011): versões locais do tamanho dos pedaços e do agendamento, sem criar
// globais do Node.

// O React soma o tamanho de cada pedaço de HTML só para heurísticas de
// streaming (quando um Suspense grande vai num pedaço separado). Ele é chamado
// para cada tag e atributo: contar bytes UTF-8 aqui custava ~10% da página
// pesada. O tamanho em unidades UTF-16 é exato para ASCII e, com acentos, só
// desloca um pouco esse limiar. A saída HTML não muda.
function __oxact_byteLength(text) {
  return text.length;
}

// O React agenda o trabalho com setTimeout(fn, 0). No runtime, um timer espera
// o próximo milissegundo; o immediate da ponte roda logo depois dos
// microtasks (event loop, fase "check"). Só este arquivo vê esta versão.
function setTimeout(fn, delay, ...args) {
  return delay
    ? globalThis.setTimeout(fn, delay, ...args)
    : globalThis.__oxact_host.setImmediate(fn, ...args);
}

function setImmediate(fn, ...args) {
  return globalThis.__oxact_host.setImmediate(fn, ...args);
}

// `useActionState` com formulário sem JS: o React identifica o estado de cada
// formulário por um hash do caminho do componente. Na build do Bun ele chama
// `Bun.hash`; aqui, FNV-1a de 32 bits. Só precisa ser estável entre o render
// que gera o formulário e o re-render com o estado (os dois no servidor).
function __oxact_hash(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// PPR (ADR-0017): o `prerender` de `react-dom/static` está neste arquivo, mas
// o `server.bun.js` não o reexporta. O servidor do oxact o acha por aqui.
if (typeof exports !== "undefined" && typeof exports.prerender === "function") {
  globalThis[Symbol.for("oxact.prerender")] = exports.prerender;
}
