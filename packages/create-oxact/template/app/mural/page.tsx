import { isActionError, type PageProps } from "@oxact/client";
import { type FormEvent, useState } from "react";
import { deixarRecado } from "./actions";
import type { Data } from "./page.server";

export default function Mural({ data }: PageProps<Data>) {
  const [erro, setErro] = useState<string | null>(null);

  async function enviar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await deixarRecado({ texto: String(new FormData(form).get("texto") ?? "") });
      form.reset();
      setErro(null);
    } catch (error) {
      setErro(isActionError(error) ? error.message : "erro inesperado");
    }
  }

  return (
    <main>
      <h1>Mural</h1>
      <form onSubmit={enviar}>
        <input name="texto" placeholder="Deixe um recado" />
        <button type="submit">Enviar</button>
      </form>
      {erro ? <p role="alert">{erro}</p> : null}
      <ul>
        {data.recados.map((recado, i) => (
          <li key={i}>{recado}</li>
        ))}
      </ul>
    </main>
  );
}
