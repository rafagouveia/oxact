"use client";

// `next/link` sobre o `Link` do oxact. Client Component (no modo RSC,
// um Server Component o usa como usa o `Link` nativo).
//
// Diferenças: `href` aceita o objeto do Next (`{ pathname, query, hash }`);
// `scroll`, `passHref` e `shallow` são aceitos e ignorados; o `href` vai como
// está escrito (com `locale`, ganha o prefixo do i18n);
// `legacyBehavior` passa `href` e `onClick` ao filho (o `<a>` antigo);
// `prefetch={null}`/`"auto"` = prefetch ao passar o mouse.

import { Link as NativeLink, useRouter } from "@oxact/client";
import {
  type AnchorHTMLAttributes,
  Children,
  cloneElement,
  isValidElement,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { formatUrl, type Url } from "./url.ts";

export type { Url, UrlObject } from "./url.ts";

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  href: Url;
  /** Ignorado (o oxact usa o `href`). */
  as?: Url;
  replace?: boolean;
  /** Aceito e ignorado: a navegação sempre rola para o topo (ou para o `#hash`). */
  scroll?: boolean;
  /** Aceito e ignorado. */
  shallow?: boolean;
  /** Aceito e ignorado. */
  passHref?: boolean;
  /** `false` desliga; `true`, `null` ou `"auto"`: prefetch ao passar o mouse. */
  prefetch?: boolean | null | "auto";
  /**
   * i18n: com um locale, o `href` ganha o prefixo dele. Sem a prop, o `href`
   * vai como está escrito, como no App Router do Next (o `Link` nativo
   * completaria com o locale da página).
   */
  locale?: string | false;
  legacyBehavior?: boolean;
  onNavigate?: (event: { preventDefault(): void }) => void;
  children?: ReactNode;
}

function navigationGuard(onNavigate: LinkProps["onNavigate"]) {
  if (!onNavigate) return () => false;
  return () => {
    let prevented = false;
    onNavigate({ preventDefault: () => (prevented = true) });
    return prevented;
  };
}

export default function Link({
  href,
  as: _as,
  scroll: _scroll,
  shallow: _shallow,
  passHref: _passHref,
  locale,
  prefetch,
  legacyBehavior,
  onNavigate,
  replace,
  children,
  onClick,
  ...rest
}: LinkProps) {
  const target = formatUrl(href);
  const router = useRouter();
  const prevented = navigationGuard(onNavigate);

  if (legacyBehavior) {
    // O filho é o `<a>`: recebe `href` e a navegação no clique.
    const child = Children.only(children) as ReactElement<{ href?: string; onClick?: (event: MouseEvent) => void }>;
    if (!isValidElement(child)) throw new Error("next/link com legacyBehavior precisa de um único elemento filho");
    return cloneElement(child, {
      href: target,
      onClick(event: MouseEvent) {
        child.props.onClick?.(event);
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        if (prevented()) return;
        if (replace) router.replace(target as never);
        else router.push(target as never);
      },
    });
  }

  return (
    <NativeLink
      {...rest}
      href={target as never}
      replace={replace}
      locale={locale ?? false}
      prefetch={prefetch !== false}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented && prevented()) event.preventDefault();
      }}
    >
      {children}
    </NativeLink>
  );
}

/** `useLinkStatus()`: a navegação do oxact não expõe estado por link. */
export function useLinkStatus(): { pending: boolean } {
  return { pending: false };
}
