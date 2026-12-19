import { Link, type LayoutProps } from "@oxact/client";

// O `Link` é um Client Component: as páginas deste grupo navegam no cliente.
export default function SiteLayout({ children }: LayoutProps) {
  return (
    <>
      <nav>
        <Link href="/">Início</Link>
        <Link href="/tabela">Tabela</Link>
        <Link href="/artigo/1">Artigo</Link>
        <Link href="/artigo/velho">Artigo antigo</Link>
        <Link href="/lenta">Lenta</Link>
        <Link href="/cache">Cache</Link>
        <Link href="/fragmento">Fragmento</Link>
        <Link href="/midia">Mídia</Link>
        <Link href="/admin">Admin</Link>
        <Link href="/quebra">Quebra</Link>
      </nav>
      {children}
    </>
  );
}
