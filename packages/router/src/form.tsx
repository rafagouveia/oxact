import { type FormHTMLAttributes, type SubmitEvent, useEffect, useRef } from "react";
import { useRouter } from "./context";
import type { Href } from "./typed-routes";

export interface FormProps extends Omit<FormHTMLAttributes<HTMLFormElement>, "action" | "method"> {
  /**
   * Página de destino (ex.: `"/busca"`): o envio vira uma navegação GET no
   * cliente, com os campos na query, como o `next/form`. Uma server action no
   * lugar da URL segue o caminho das actions (com e sem JS).
   */
  action: Href | ((formData: FormData) => void | Promise<void>);
  /** Substitui a entrada do histórico em vez de empilhar. */
  replace?: boolean;
  /** Carrega a rota de destino quando o formulário aparece na tela (padrão: sim). */
  prefetch?: boolean;
}

function isSameOrigin(url: URL): boolean {
  return typeof location !== "undefined" && url.origin === location.origin;
}

/**
 * `<form>` de busca e filtros. Sem JS, é um formulário GET comum. Com JS, o
 * envio navega no cliente (sem recarregar) e a rota de destino é buscada
 * antes, quando o formulário fica visível.
 */
export function Form({ action, replace, prefetch = true, onSubmit, ...rest }: FormProps) {
  const router = useRouter();
  const ref = useRef<HTMLFormElement>(null);
  const target = typeof action === "string" ? action : null;

  useEffect(() => {
    const form = ref.current;
    if (!prefetch || target === null || !form || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      const url = new URL(target, location.href);
      if (isSameOrigin(url)) router.prefetch((url.pathname + url.search) as Href);
    });
    observer.observe(form);
    return () => observer.disconnect();
  }, [prefetch, target, router]);

  if (target === null) {
    // Server action: o React e o oxact cuidam do envio.
    return <form {...rest} ref={ref} action={action as (formData: FormData) => void} onSubmit={onSubmit} />;
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    onSubmit?.(event);
    if (event.defaultPrevented || target === null) return;
    const submitter = event.nativeEvent.submitter;
    // Botão com formAction/formMethod/formTarget próprios: o navegador decide.
    if (
      submitter?.hasAttribute("formaction") ||
      submitter?.hasAttribute("formmethod") ||
      submitter?.hasAttribute("formtarget") ||
      (rest.target && rest.target !== "_self")
    ) {
      return;
    }
    const url = new URL(target, location.href);
    if (!isSameOrigin(url)) return;
    event.preventDefault();
    const data = new FormData(event.currentTarget, submitter);
    // Como um GET do navegador: a query vem só dos campos.
    url.search = "";
    for (const [name, value] of data) {
      if (typeof value === "string") url.searchParams.append(name, value);
    }
    const href = (url.pathname + url.search + url.hash) as Href;
    if (replace) router.replace(href);
    else router.push(href);
  }

  return <form {...rest} ref={ref} action={target} method="get" onSubmit={handleSubmit} />;
}
