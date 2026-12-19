import { Image } from "@oxact/client/image";
import hero from "../_img/hero.png";

// A mesma capa (PNG de 2400×1600, 7 MB) nos três frameworks, com o componente
// de imagem de cada um: mede os bytes que o navegador baixa e o otimizador.
export default function Page() {
  return (
    <main>
      <h1>Imagem</h1>
      <Image src={hero} alt="capa" priority sizes="(max-width: 48rem) 100vw, 48rem" style={{ width: "100%", height: "auto" }} />
    </main>
  );
}
