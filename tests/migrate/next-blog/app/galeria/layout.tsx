"use client";

import { useSelectedLayoutSegment } from "next/navigation";

export default function GaleriaLayout({ children, modal }: { children: React.ReactNode; modal: React.ReactNode }) {
  // O que o slot @modal mostra (null com o default.tsx).
  const foto = useSelectedLayoutSegment("modal");
  return (
    <section id="galeria-layout" data-modal={foto ? "aberto" : "fechado"}>
      {children}
      {modal}
    </section>
  );
}
