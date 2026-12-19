"use server";

import { ActionError, action, hashPassword, verifyPassword } from "@oxact/server/actions";
import { z } from "zod";

// Demonstração: um usuário fixo. O hash Argon2id é calculado em Rust.
let usuarios: Promise<Record<string, { nome: string; hash: string; roles: string[] }>> | undefined;
function carregarUsuarios() {
  usuarios ??= hashPassword("senha-da-ana").then((hash) => ({
    ana: { nome: "Ana", hash, roles: ["admin"] },
  }));
  return usuarios;
}

export const entrar = action(
  {
    input: z.object({ usuario: z.string().trim().min(1).max(50), senha: z.string().min(1).max(200) }),
    policy: "public",
    // Freia tentativa de força bruta: 5 por minuto por IP.
    rateLimit: { max: 5, perSeconds: 60 },
  },
  async ({ usuario, senha }, { session }) => {
    const conta = (await carregarUsuarios())[usuario];
    if (!conta || !(await verifyPassword(senha, conta.hash))) {
      throw new ActionError("usuário ou senha inválidos");
    }
    session.signIn(usuario, { nome: conta.nome, roles: conta.roles });
    return { nome: conta.nome };
  },
);

export const sair = action({ input: z.object({}), policy: "authenticated" }, (_input, { session }) => {
  session.signOut();
});
