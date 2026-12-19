"use client";

import { useRouter } from "next/navigation";
import { use } from "react";

export default function FotoModal({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  return (
    <div role="dialog" id="modal">
      <p>Foto {id} no modal</p>
      <button type="button" onClick={() => router.back()}>
        Fechar
      </button>
    </div>
  );
}
