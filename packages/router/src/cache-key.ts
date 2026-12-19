// Chave de `"use cache"` (Fase 15): os argumentos (ou as props, num
// componente) como texto estável. Usada no servidor e, num componente, também
// para o id do fragmento que o navegador hidrata.

/** Chaves maiores que isso são erro (argumentos grandes demais para a chave). */
const MAX_KEY = 4096;

/**
 * Argumentos como texto estável: objetos com as chaves em ordem, `Date` como
 * ISO. Função, símbolo, `Map`, instância de classe... não têm uma forma
 * estável: erro, em vez de uma chave que ignora parte da entrada.
 */
export function argsKey(args: readonly unknown[], what: string): string {
  const seen = new Set<object>();
  const encode = (value: unknown, path: string): unknown => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (value === undefined) return { $u: 1 };
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return { $n: String(value) };
      return value;
    }
    if (typeof value === "bigint") return { $b: value.toString() };
    if (typeof value === "object") {
      if (value instanceof Date) return { $d: value.toISOString() };
      if (seen.has(value)) throw new TypeError(`${what}: argumento circular em ${path}`);
      seen.add(value);
      try {
        if (Array.isArray(value)) return value.map((item, i) => encode(item, `${path}[${i}]`));
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          throw new TypeError(`${what}: argumento ${path} não é serializável (${proto?.constructor?.name ?? "objeto"}); use valores JSON`);
        }
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) out[key] = encode((value as Record<string, unknown>)[key], `${path}.${key}`);
        return out;
      } finally {
        seen.delete(value);
      }
    }
    throw new TypeError(`${what}: argumento ${path} não é serializável (${typeof value}); use valores JSON`);
  };
  const key = JSON.stringify(args.map((arg, i) => encode(arg, `#${i}`)));
  if (key.length > MAX_KEY) throw new TypeError(`${what}: argumentos grandes demais para a chave (${key.length} > ${MAX_KEY} caracteres)`);
  return key;
}

