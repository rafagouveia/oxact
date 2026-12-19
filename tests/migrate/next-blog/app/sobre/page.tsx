import Script from "next/script";
import { Relogio } from "./relogio-lazy";

export const metadata = { title: "Sobre" };

export default function Sobre() {
  return (
    <>
      <h1>Sobre</h1>
      <p id="site">{process.env.SITE_NOME}</p>
      <Relogio />
      <Script id="contador">{`window.__contador = (window.__contador || 0) + 1;`}</Script>
    </>
  );
}
