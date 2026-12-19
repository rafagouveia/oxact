// Contrato entre o SSR (`createServerApp`) e o renderizador de React Server
// Components (`@oxact/rsc`, ADR-0014). Só tipos: sem a flag `rsc`, nada
// do Flight entra no bundle.

import type { ResolvedRoute, RouteTable, ServerModule } from "@oxact/router";
import type { ReactNode } from "react";
import type { RequestContext } from "./headers.ts";

/** Ponte do runtime para uma resposta (subconjunto do `__oxact_host`). */
export interface RscHost {
  chunk(id: number, data: Uint8Array | string): boolean | Promise<boolean>;
}

/** Corpo de uma resposta, já com o shell pronto. */
export interface RscBody {
  pipe(host: RscHost, id: number, done: () => void, fail: (error: unknown) => void): void;
  cancel(reason?: unknown): void;
}

export interface RscSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
}

export interface RscRequest {
  /** Rota resolvida no SSR (loader, metadata, status), com os módulos do grafo rsc. */
  resolved: ResolvedRoute;
  pathname: string;
  searchParams: URLSearchParams;
  context: RequestContext;
  signal: RscSignal;
}

export interface RscHtmlOptions extends RscRequest {
  /** Providers do SSR (sessão, router, nonce...) em volta da raiz do Flight. */
  wrap(root: ReactNode): ReactNode;
  nonce?: string;
  bootstrapModules: string[];
  /** Conteúdo do script inline de hidratação (`self.__oxact=...`). */
  bootstrapScript?: string;
  /** `false`: sem JS; `true`: sempre; `null`: só se a página usar algum Client Component. */
  hydrate: boolean | null;
  /** Estado do `useActionState` depois de um formulário sem JS (forms.rs). */
  formState?: unknown;
  onError(error: unknown): void;
}

export interface RscRenderer {
  /** Tabela do grafo rsc (layouts, páginas, loading, error, especiais). */
  routes: RouteTable<ServerModule>;
  /** HTML: Flight → React → HTML, com o Flight inline para a hidratação. */
  html(options: RscHtmlOptions): Promise<RscBody>;
  /** Só o Flight (navegação no cliente, `/_oxact/rsc/...`). */
  flight(request: RscRequest): RscBody;
}
