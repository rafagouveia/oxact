import { Link } from "@oxact/client";

export const metadata = { title: "Admin" };

export default function AdminPage() {
  return (
    <main>
      <h1 id="titulo">Admin</h1>
      <Link href="/admin/financeiro">Financeiro</Link>
    </main>
  );
}
