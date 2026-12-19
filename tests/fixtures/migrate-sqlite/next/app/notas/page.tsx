import { Notes } from "../ui";
import { db, owner } from "../store";
export const dynamic="force-dynamic";
export default async function Page(){
  const user=await owner();
  const conn=db();
  try {
    const notes=conn.prepare("SELECT body FROM notes WHERE owner=? ORDER BY id").all(user).map(x=>String(x.body));
    return <Notes user={user} notes={notes}/>;
  } finally {conn.close();}
}
