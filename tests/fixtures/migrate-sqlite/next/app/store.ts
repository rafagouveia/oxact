import { DatabaseSync } from "node:sqlite";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

export function db() { return new DatabaseSync(process.env.PILOT_DB!); }
export async function owner(){
  const token=(await cookies()).get("pilot")?.value;
  if (!token) redirect("/");
  const conn=db();
  try {
    const row=conn.prepare("SELECT owner FROM sessions WHERE token=? AND expires>?").get(token,Date.now());
    if (!row) redirect("/");
    return String(row.owner);
  } finally {conn.close();}
}
