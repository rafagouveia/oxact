import { i18n, type Locale } from "@/i18n-config";

const TEXTOS: Record<Locale, string> = { "pt-BR": "Olá, visitante", en: "Hello, visitor" };

export function generateStaticParams() {
  return i18n.locales.map((lang) => ({ lang }));
}

export default async function Saudacao({ params }: { params: Promise<{ lang: Locale }> }) {
  const { lang } = await params;
  return <h1 id="saudacao">{TEXTOS[lang]}</h1>;
}
