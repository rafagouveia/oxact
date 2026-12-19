// util para o React (ADR-0011). A build de strings só usa o TextEncoder para
// entregar HTML a um ReadableStream (renderToReadableStream), que o oxact
// não usa: os nativos do runtime bastam.

export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;
export default { TextEncoder, TextDecoder };
