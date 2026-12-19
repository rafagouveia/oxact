// CSS que o servidor mandou inline (`<style data-href>`): avisa o carregador
// de chunks do Vite que a folha já está na página. Sem isso, ao hidratar ou
// navegar, ele baixaria de novo o mesmo arquivo em `<link>`.
//
// O Vite confere os `<link rel="stylesheet">` do documento na primeira carga
// de chunk; um `<link disabled>` com o mesmo href não é baixado nem aplicado.

export function markInlineStyles(): void {
  for (const style of Array.from(document.querySelectorAll<HTMLStyleElement>("style[data-href]"))) {
    for (const href of (style.dataset.href ?? "").split(/\s+/)) {
      if (!href) continue;
      const absolute = new URL(href, location.href).href;
      const exists = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).some(
        (link) => link.href === absolute,
      );
      if (exists) continue;
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.disabled = true;
      link.dataset.rrInline = "";
      link.href = href;
      document.head.appendChild(link);
    }
  }
}
