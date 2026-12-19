import { type ComponentType, createContext, type ReactElement, type ReactNode, Suspense, useContext } from "react";
import { argsKey } from "./cache-key";
import { RouterContext, type RouterContextValue } from "./context";

/**
 * Cache de fragmento: o HTML de um pedaço da página fica guardado no Rust e as
 * próximas renderizações pulam esse trecho. Vale também para páginas de quem
 * está logado, onde o ISR de página inteira não se aplica.
 *
 * No navegador o fragmento é um componente comum: hidrata sobre o HTML que veio
 * do cache e segue interativo. Por isso o conteúdo não pode depender do usuário
 * (sessão) nem de dados que mudem sem invalidar o cache (`ttl`/`tags`).
 */
export interface FragmentRenderer {
  /**
   * HTML do fragmento: do cache, ou renderizado agora (com o `router` da
   * página em contexto) e guardado.
   */
  html(
    id: string,
    children: ReactNode,
    options: { ttl: number; tags: string[] },
    router: RouterContextValue,
  ): string;
  /**
   * Componente `"use cache"`: renderiza `element` à parte, sem requisição nem
   * sessão; o prazo e as tags vêm de `cacheLife`/`cacheTag` lá dentro.
   */
  scoped?(key: string, element: ReactNode, router: RouterContextValue, what: string): string;
  /** Produção: o HTML vai para o cache. Em dev, um erro de uso vira exceção. */
  production?: boolean;
}

/** Fornecido pelo servidor; não existe no navegador. */
export const FragmentContext = createContext<FragmentRenderer | null>(null);

let serverRenderer: FragmentRenderer | null = null;

/** Onde o renderizador fica para os Server Components. */
export const FRAGMENT_RENDERER = Symbol.for("oxact.fragmentRenderer");

/**
 * O servidor registra o renderizador uma vez, em vez de um provider por
 * requisição. No bundle do navegador nunca é chamado.
 */
export function setFragmentRenderer(renderer: FragmentRenderer | null): void {
  serverRenderer = renderer;
  // O `<Cached>` dos Server Components (ADR-0014) roda em outra cópia deste
  // pacote, no grafo `rsc`: acha o renderizador por aqui.
  (globalThis as { [FRAGMENT_RENDERER]?: FragmentRenderer | null })[FRAGMENT_RENDERER] = renderer;
}

export interface CachedProps {
  /** Identifica o conteúdo: inclua o que o diferencia (ex.: `produto:${id}`). */
  id: string;
  /** Segundos (padrão: 60). */
  ttl?: number;
  /** Invalidação com `revalidateTag`. */
  tags?: string[];
  children: ReactNode;
}

const CONTENTS = { display: "contents" } as const;

/**
 * Renderiza `children` uma vez e reaproveita o HTML até o `ttl` vencer ou uma
 * das `tags` ser invalidada. Dentro dele não use `useId` nem dados assíncronos
 * (`use`, Suspense): o trecho é renderizado à parte, de forma síncrona.
 */
export function Cached({ id, ttl = 60, tags = [], children }: CachedProps) {
  const renderer = useContext(FragmentContext) ?? serverRenderer;
  const router = useContext(RouterContext);
  // A fronteira de Suspense limita o estrago se o HTML guardado e o do
  // navegador divergirem: só este trecho é refeito no cliente.
  return (
    <Suspense fallback={null}>
      {renderer ? (
        <div
          data-rr-fragment={id}
          style={CONTENTS}
          dangerouslySetInnerHTML={{ __html: renderer.html(id, children, { ttl, tags }, router) }}
        />
      ) : (
        <div data-rr-fragment={id} style={CONTENTS}>
          {children}
        </div>
      )}
    </Suspense>
  );
}

/**
 * Corpo de um componente `"use cache"` (gerado pelo plugin do Vite). `id` é
 * `arquivo#nome@hash`; a chave soma as props, que precisam ser JSON. No
 * navegador é um componente comum, como o `<Cached>`.
 */
export function cacheComponent<P extends object>(id: string, args: unknown[], Inner: ComponentType<P>): ReactElement {
  return <UseCacheBoundary id={id} props={(args[0] ?? {}) as P} Inner={Inner as ComponentType<object>} />;
}

function UseCacheBoundary({ id, props, Inner }: { id: string; props: object; Inner: ComponentType<object> }) {
  const renderer = useContext(FragmentContext) ?? serverRenderer;
  const router = useContext(RouterContext);
  const name = id.split("@")[0];
  if (renderer?.scoped) {
    const what = `"use cache" (${name})`;
    const html = renderer.scoped(`${id}:${argsKey([props], what)}`, <Inner {...props} />, router, what);
    return (
      <Suspense fallback={null}>
        <div data-rr-fragment={name} style={CONTENTS} dangerouslySetInnerHTML={{ __html: html }} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <div data-rr-fragment={name} style={CONTENTS}>
        <Inner {...props} />
      </div>
    </Suspense>
  );
}
