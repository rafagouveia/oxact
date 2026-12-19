import type { MetadataArgs } from "@oxact/client";

// Metadata gerada no servidor (Fase 11) numa página sem JS (Fase 12): o
// preload da imagem `priority` e o header `Link` continuam saindo.
export function generateMetadata({ searchParams }: MetadataArgs) {
  const origem = searchParams.get("de");
  return {
    // O layout aplica o template ("%s · oxact").
    title: origem ? `Mídia (de ${origem})` : "Mídia",
    description: "Imagens, fontes e scripts só onde são usados.",
  };
}
