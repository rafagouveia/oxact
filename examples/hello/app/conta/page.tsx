import { isActionError, useSession } from "@oxact/client";
import { type FormEvent, useState } from "react";
import { entrar, sair } from "./actions";

export const metadata = { title: "Conta" };

export default function ContaPage() {
  const session = useSession();
  const [erro, setErro] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErro(null);
    try {
      await entrar(new FormData(event.currentTarget));
    } catch (error) {
      setErro(isActionError(error) ? mensagem(error) : "erro inesperado");
    }
  }

  if (session) {
    return (
      <main>
        <h1 id="titulo">Conta</h1>
        <p id="ola">Olá, {String(session.data.nome ?? session.user)}</p>
        <button id="sair" type="button" onClick={() => sair({})}>
          Sair
        </button>
      </main>
    );
  }
  return (
    <main>
      <h1 id="titulo">Entrar</h1>
      <form id="login" onSubmit={onSubmit}>
        <input name="usuario" placeholder="usuário (ana)" />
        <input name="senha" type="password" placeholder="senha (senha-da-ana)" />
        <button type="submit">Entrar</button>
      </form>
      {erro ? <p id="erro" role="alert">{erro}</p> : null}
    </main>
  );
}

function mensagem(error: { code: string; message: string; issues: { path: string }[] }) {
  if (error.code === "validation") return `campos inválidos: ${error.issues.map((i) => i.path).join(", ")}`;
  return error.message;
}
