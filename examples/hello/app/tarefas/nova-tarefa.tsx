import { isActionError } from "@oxact/client";
import { type FormEvent, useState } from "react";
import { criarTarefa } from "./actions";

export function NovaTarefa() {
  const [resultado, setResultado] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const tarefa = await criarTarefa({ titulo: String(form.get("titulo") ?? "") });
      setResultado(`"${tarefa.titulo}" criada por ${tarefa.autor}`);
    } catch (error) {
      setResultado(isActionError(error) ? error.message : "erro inesperado");
    }
  }

  return (
    <form id="nova-tarefa" onSubmit={onSubmit}>
      <input name="titulo" placeholder="nova tarefa" />
      <button type="submit">Criar</button>
      {resultado ? <p id="resultado">{resultado}</p> : null}
    </form>
  );
}
