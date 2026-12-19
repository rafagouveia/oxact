"use server";
import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { db, owner } from "./store";

export async function login({user,password}:{user:string,password:string}){
  if(typeof user!=="string"||typeof password!=="string"||!user||user.length>40||!password||password.length>200)return false;
  const conn=db();
  try{
    const account=conn.prepare("SELECT hash FROM accounts WHERE username=?").get(user);
    if(!account)return false;
    const [, , , , salt, tag]=String(account.hash).split("$");
    const result=await new Promise<Buffer>((resolve,reject)=>
      argon2("argon2id",{message:password,nonce:Buffer.from(salt,"base64"),memory:19456,passes:2,parallelism:1,tagLength:32},
        (err,value)=>err?reject(err):resolve(value)));
    if(!timingSafeEqual(result,Buffer.from(tag,"base64"))) return false;
    const token=randomBytes(32).toString("hex");
    conn.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token,user,Date.now()+1800000);
    (await cookies()).set("pilot",token,{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:1800});
    return true;
  } finally {conn.close();}
}
export async function save({body}:{body:string}){
  const user=await owner();
  if(typeof body!=="string" || !body.trim() || body.length>100)throw Error("Nota inválida");
  const conn=db();
  try {conn.prepare("INSERT INTO notes(owner,body) VALUES(?,?)").run(user,body.trim());}
  finally {conn.close();}
}
export async function logout(_data:Record<string,never>){
  await owner();
  const jar=await cookies();
  const conn=db();
  try {conn.prepare("DELETE FROM sessions WHERE token=?").run(jar.get("pilot")!.value);}
  finally {conn.close();}
  jar.delete("pilot");
}
