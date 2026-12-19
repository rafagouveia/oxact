"use server";
import { action, verifyPassword } from "@oxact/server/actions";
import { db } from "@oxact/server/db";
import { z } from "zod";

export const login = action(
  {
    input:z.object({user:z.string().min(1).max(40),password:z.string().min(1).max(200)}),
    policy:"public", rateLimit:{max:5,perSeconds:60}
  },
  async ({user,password},{session})=>{
    const [account]=await db.query<{hash:string}>("SELECT hash FROM accounts WHERE username=?",[user]);
    if(!account || !await verifyPassword(password,account.hash)) return false;
    session.signIn(user,{});
    return true;
  }
);
export const save = action(
  {input:z.object({body:z.string().trim().min(1).max(100)}),policy:"authenticated"},
  async ({body},{session})=>{
    if (!session.user) throw Error("Sessão necessária");
    await db.execute("INSERT INTO notes(owner,body) VALUES(?,?)",[session.user,body]);
  }
);
export const logout = action(
  {input:z.object({}),policy:"authenticated"},
  (_,{session})=>{session.signOut();}
);
