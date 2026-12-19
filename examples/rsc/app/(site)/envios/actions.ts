"use server";
import { redirect } from "@oxact/client";
import { action } from "@oxact/server/actions";
import { z } from "zod";

// Funciona com e sem JS: sem JS, o navegador manda o formulário para a
// própria página e o Rust responde 303 (ou re-renderiza com o erro).
export const deixarRecado = action(
  {
    input: z.object({ texto: z.string().trim().min(3, "escreva pelo menos 3 letras").max(80) }),
    policy: "public",
  },
  async ({ texto }) => redirect(`/envios?recado=${encodeURIComponent(texto)}`),
);

// Upload: tamanho, quantidade e tipo (pelos bytes) são checados no Rust
// antes de qualquer JS; o arquivo chega aqui como `File`, lido sob demanda.
export const enviarFoto = action(
  {
    input: z.object({ legenda: z.string().trim().min(2).max(60), foto: z.file() }),
    policy: "public",
    upload: { maxBytes: 256 * 1024, maxFiles: 1, types: ["image/png", "image/jpeg", "image/webp"] },
  },
  async ({ legenda, foto }) => {
    const bytes = await foto.bytes();
    const query = new URLSearchParams({ foto: foto.name, tipo: foto.type, bytes: String(bytes.length), legenda });
    redirect(`/envios?${query}`);
  },
);
