"use client";
import { useState, type FormEvent } from "react";
import { login, save, logout } from "./actions";

export function Login() {
  const [error,setError] = useState("");
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    try {
      const form = new FormData(event.currentTarget);
      const ok = await login({user:String(form.get("user")), password:String(form.get("password"))});
      if (ok) location.replace("/notas");
      else setError("Confira os dados de acesso.");
    } catch {setError("Não foi possível entrar.");}
  }
  return <><h1>Entrar</h1><form onSubmit={submit}>
    <label>Usuário<input name="user" required autoComplete="username" maxLength={40}/></label>
    <label>Senha<input name="password" type="password" required autoComplete="current-password" maxLength={200}/></label>
    <button type="submit">Entrar</button>
    <p role="alert">{error}</p>
  </form></>;
}

export function Notes({user,notes}:{user:string,notes:string[]}) {
  const [message,setMessage] = useState("");
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const body=String(new FormData(form).get("body")).trim();
      if (!body) return setMessage("Digite uma nota.");
      await save({body});
      location.reload();
    } catch { setMessage("Não foi possível salvar."); }
  }
  async function leave(){
    try { await logout({}); location.replace("/"); }
    catch { setMessage("Não foi possível sair."); }
  }
  return <><h1>Notas de {user}</h1>
    <ul>{notes.map((note,i)=><li key={i}>{note}</li>)}</ul>
    <form onSubmit={submit}>
      <label>Nova nota<input name="body" required maxLength={100}/></label>
      <button type="submit">Salvar</button>
      <p role="status">{message}</p>
    </form>
    <button type="button" onClick={leave}>Sair</button>
  </>;
}
