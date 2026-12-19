"use client";

// Formulários sem JS no modo RSC: a página é um Client Component (usa
// useActionState). O POST nativo passa pelo portão do Rust (forms.rs) e a
// re-renderização com o estado volta pelo caminho de HTML.
import { Form, useSearchParams } from "@oxact/client";
import { useActionState } from "react";
import { deixarRecado, enviarFoto } from "./actions";

export default function EnviosPage() {
  const params = useSearchParams();
  const [recado, enviarRecado, enviando] = useActionState(deixarRecado, null);
  const [foto, mandarFoto] = useActionState(enviarFoto, null);
  return (
    <main>
      <h1 id="titulo">Envios</h1>

      {/* Sem JS: POST para esta URL, validado no Rust, 303 ou re-render com o erro. */}
      <form id="recado" action={enviarRecado}>
        <input name="texto" placeholder="seu recado" />
        <button type="submit" disabled={enviando}>
          Deixar recado
        </button>
        {recado && !recado.ok ? (
          <p id="recado-erro">{recado.error.issues?.[0]?.message ?? recado.error.message}</p>
        ) : null}
      </form>
      {params.get("recado") ? <p id="recado-ok">Recado: {params.get("recado")}</p> : null}

      <form id="foto" action={mandarFoto}>
        <input name="legenda" placeholder="legenda" />
        <input type="file" name="foto" accept="image/*" />
        <button type="submit">Enviar foto</button>
        {foto && !foto.ok ? <p id="foto-erro">{foto.error.message}</p> : null}
      </form>
      {params.get("foto") ? (
        <p id="foto-ok">
          {params.get("legenda")}: {params.get("foto")} ({params.get("tipo")}, {params.get("bytes")} bytes)
        </p>
      ) : null}

      {/* <Form>: GET com navegação no cliente (e sem JS, um formulário comum). */}
      <Form id="busca" action="/envios">
        <input name="q" placeholder="buscar" />
        <button type="submit">Buscar</button>
      </Form>
      {params.get("q") ? <p id="busca-ok">Busca: {params.get("q")}</p> : null}
    </main>
  );
}
