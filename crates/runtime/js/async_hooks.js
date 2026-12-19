// `node:async_hooks` em dev, para o AsyncLocalStorage que o plugin-rsc injeta
// no Flight (modo RSC, ADR-0014): o `AsyncVariable` do runtime, criado na
// primeira chamada. Em produção o mesmo shim entra no bundle (rsc.ts).

export class AsyncLocalStorage {
  #variable;
  #get() {
    return (this.#variable ??= new globalThis.__oxact_host.asyncContext.Variable());
  }
  run(store, fn, ...args) {
    const previous = this.#get().enter(store);
    try {
      return fn(...args);
    } finally {
      globalThis.__oxact_host.asyncContext.restore(previous);
    }
  }
  getStore() {
    return this.#variable?.get();
  }
}
export default { AsyncLocalStorage };
