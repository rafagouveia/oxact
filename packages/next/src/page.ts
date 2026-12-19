// Props de página e layout no formato do Next 15+: `params` e `searchParams`
// como promises. O oxact entrega `params` como objeto e `searchParams`
// como `URLSearchParams`; `nextPageProps(props)` devolve os dois como uma
// promise já resolvida que também é o próprio objeto, então `await params`,
// `use(params)` e `params.slug` (Next 14) funcionam. O codemod aplica isto
// nas páginas, nos layouts e no `generateMetadata`.

type SearchRecord = Record<string, string | string[]>;

/** Promise já resolvida (o `use()` do React lê sem suspender) com as chaves do valor. */
function settled<V extends object>(value: V): Promise<V> & V {
  const promise = Promise.resolve(value) as Promise<V> & { status?: string; value?: V };
  promise.status = "fulfilled";
  promise.value = value;
  return Object.assign(promise, value) as Promise<V> & V;
}

/** `URLSearchParams` → o objeto do Next (chave repetida vira array). */
export function searchParamsRecord(search: unknown): SearchRecord {
  if (!(search instanceof URLSearchParams)) return { ...((search as SearchRecord | null) ?? {}) };
  const out: SearchRecord = {};
  for (const [key, value] of search) {
    const current = out[key];
    out[key] = current === undefined ? value : Array.isArray(current) ? [...current, value] : [current, value];
  }
  return out;
}

export function nextPageProps<T>(props: T): T {
  const source = (props ?? {}) as { params?: object; searchParams?: unknown };
  return {
    ...source,
    params: settled({ ...(source.params ?? {}) }),
    searchParams: settled(searchParamsRecord(source.searchParams)),
  } as T;
}
