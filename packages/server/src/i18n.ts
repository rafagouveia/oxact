// Dicionários de i18n no servidor, sem biblioteca: um JSON por locale,
// carregado sob demanda e guardado por isolate.
//
//   // app/_i18n.ts
//   import { defineDictionaries } from "@oxact/server/i18n";
//   export const dictionary = defineDictionaries({
//     pt: () => import("./_dicionarios/pt.json"),
//     en: () => import("./_dicionarios/en.json"),
//   });
//
//   // num loader, em generateMetadata ou num Server Component
//   const t = await dictionary(); // o locale da requisição (getLocale())
//
// O JSON entra no bundle do servidor como módulo (o `import()` vira um chunk
// carregado uma vez); nada vai ao navegador além do que a página devolver.

import { getLocale } from "./headers";

export { getLocale } from "./headers";

type Loader<T> = () => T | Promise<T | { default: T }>;

/**
 * Um carregador de dicionários por locale. Locale sem dicionário cai no do
 * locale padrão da config (ou no primeiro da lista).
 */
export function defineDictionaries<T>(loaders: Record<string, Loader<T>>): (locale?: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  const names = Object.keys(loaders);
  if (names.length === 0) throw new Error("defineDictionaries: nenhum dicionário");
  return (locale = getLocale()) => {
    const config = (globalThis as { __OXACT_I18N__?: { defaultLocale: string } | null }).__OXACT_I18N__;
    const name = loaders[locale] ? locale : config && loaders[config.defaultLocale] ? config.defaultLocale : names[0];
    let promise = cache.get(name);
    if (!promise) {
      promise = Promise.resolve(loaders[name]()).then((module) =>
        module && typeof module === "object" && "default" in module ? (module as { default: T }).default : (module as T),
      );
      promise.catch(() => cache.delete(name));
      cache.set(name, promise);
    }
    return promise;
  };
}
