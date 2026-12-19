import { Link } from "@oxact/client";
import { localFont } from "@oxact/client/font";
import { Image } from "@oxact/client/image";
import { Script } from "@oxact/client/script";
import hero from "./_img/hero.png";

// Fonte só desta rota: o preload sai aqui e não nas outras páginas.
const titulo = localFont({ src: "../_fonts/rr-teste.woff2", family: "RR Teste", variable: "--font-titulo" });


// Sem estado, efeitos nem handlers: o build detecta e a página sai sem JS.
export default function MidiaPage() {
  return (
    <main className={titulo.variable}>
      <h1 id="titulo" className={titulo.className}>
        Mídia
      </h1>
      <Image
        id="hero"
        src={hero}
        alt="Gradiente com círculos (imagem gerada por script)"
        priority
        placeholder="blur"
        sizes="(max-width: 48rem) 100vw, 48rem"
        style={{ width: "100%", height: "auto" }}
      />
      <p>Imagem de public/, com largura fixa (srcset 1x e 2x):</p>
      <Image id="mar" src="/galeria/mar.png" alt="Outro gradiente" width={400} height={250} />
      <p>
        <Link href="/sobre">Sobre</Link>
      </p>
      <Script src="/script-teste.js" />
      <Script src="/script-teste.js" />
      <Script src="/script-ocioso.js" strategy="lazyOnload" />
      <Script src="/script-antes.js" strategy="beforeInteractive" />
    </main>
  );
}
