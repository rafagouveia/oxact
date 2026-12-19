import type { AnchorHTMLAttributes, MouseEvent } from "react";
import { useLocale, useRouter } from "./context";
import { i18nConfig, localizeHref } from "./i18n";
import type { Href } from "./typed-routes";

export interface LinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  /** Com typed routes, só rotas do app (ou endereços externos). */
  href: Href;
  /** Substitui a entrada do histórico em vez de empilhar. */
  replace?: boolean;
  /** Carrega a rota ao passar o mouse ou focar (padrão: sim). */
  prefetch?: boolean;
  /**
   * i18n: o `href` ganha o prefixo do locale da página (`/sobre` → `/en/sobre`).
   * Um locale troca o idioma; `false` deixa o `href` como está (rota fora de `[lang]`).
   */
  locale?: string | false;
}

function isSameOrigin(href: string): boolean {
  if (typeof location === "undefined") return false;
  try {
    return new URL(href, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

/** `<a>` com navegação no cliente, sem recarregar a página. */
export function Link({ href: target, replace, prefetch = true, locale, onClick, onMouseEnter, onFocus, ...rest }: LinkProps) {
  const router = useRouter();
  const current = useLocale();
  const href = (
    locale === false || !i18nConfig() ? target : localizeHref(target, locale ?? current)
  ) as Href;

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      (rest.target && rest.target !== "_self") ||
      rest.download !== undefined ||
      !isSameOrigin(href)
    ) {
      return;
    }
    event.preventDefault();
    if (replace) router.replace(href);
    else router.push(href);
  }

  const warm = () => {
    if (prefetch && isSameOrigin(href)) router.prefetch(href);
  };

  return (
    <a
      {...rest}
      href={href}
      // Fora das Speculation Rules (páginas sem JS) também.
      data-no-prefetch={prefetch ? undefined : ""}
      onClick={handleClick}
      onMouseEnter={(event) => {
        onMouseEnter?.(event);
        warm();
      }}
      onFocus={(event) => {
        onFocus?.(event);
        warm();
      }}
    />
  );
}
