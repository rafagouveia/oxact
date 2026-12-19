// `next/dynamic`: `React.lazy` + `Suspense`.
//
//   const Mapa = dynamic(() => import("./mapa"), { ssr: false, loading: () => <p>…</p> });
//
// `ssr: false`: no servidor (e na hidratação) sai o `loading`; o componente
// só carrega no navegador, depois de montar.

import { type ComponentType, lazy, type ReactNode, Suspense } from "react";
import { ClientOnly } from "./client-only.tsx";

export interface DynamicOptionsLoadingProps {
  error?: Error | null;
  isLoading?: boolean;
  pastDelay?: boolean;
  retry?: () => void;
  timedOut?: boolean;
}

type Loaded<P> = ComponentType<P> | { default: ComponentType<P> };
type Loader<P> = () => Promise<Loaded<P>> | Loaded<P>;

export interface DynamicOptions<P> {
  loader?: Loader<P>;
  loading?: (props: DynamicOptionsLoadingProps) => ReactNode;
  ssr?: boolean;
  /** Aceito e ignorado (era do webpack). */
  loadableGenerated?: unknown;
}

export default function dynamic<P = Record<string, never>>(
  loaderOrOptions: Loader<P> | DynamicOptions<P>,
  options: DynamicOptions<P> = {},
): ComponentType<P> {
  const opts = typeof loaderOrOptions === "function" ? options : { ...loaderOrOptions, ...options };
  const loader = typeof loaderOrOptions === "function" ? loaderOrOptions : loaderOrOptions.loader;
  if (!loader) throw new Error("next/dynamic: informe a função que importa o componente");
  const Lazy = lazy(async () => {
    const loaded = await loader();
    const component = typeof loaded === "object" && loaded !== null && "default" in loaded ? loaded.default : loaded;
    return { default: component as ComponentType<P> };
  });
  const fallback = opts.loading ? opts.loading({ isLoading: true, pastDelay: true, error: null }) : null;
  const clientOnly = opts.ssr === false;

  // Sem hooks aqui: o `dynamic()` também serve a Server Components (modo RSC).
  function Dynamic(props: P) {
    const content = (
      <Suspense fallback={fallback}>
        <Lazy {...(props as P & object)} />
      </Suspense>
    );
    return clientOnly ? <ClientOnly fallback={fallback}>{content}</ClientOnly> : content;
  }
  Dynamic.displayName = "Dynamic";
  return Dynamic as ComponentType<P>;
}
