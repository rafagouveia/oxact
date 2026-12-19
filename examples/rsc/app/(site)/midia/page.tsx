import { localFont } from "@oxact/client/font";
import { Image } from "@oxact/client/image";
import hero from "../../_img/hero.png";

const titulo = localFont({ src: "../../_img/rr-teste.woff2", family: "RR Teste", variable: "--font-titulo" });

export const metadata = { title: "Mídia" };

// <Image> e fontes em Server Components.
export default function Midia() {
  return (
    <main className={titulo.variable}>
      <h1 id="titulo" className={titulo.className}>
        Mídia
      </h1>
      <Image id="hero" src={hero} alt="Gradiente" priority placeholder="blur" style={{ width: "100%", height: "auto" }} />
      <Image id="mar" src="/mar.png" alt="Outro gradiente" width={400} height={250} />
    </main>
  );
}
