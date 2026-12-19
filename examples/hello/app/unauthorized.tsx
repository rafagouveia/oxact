import { Link } from "@oxact/client";

export default function Unauthorized() {
  return (
    <main>
      <h1 id="titulo">Entre para continuar</h1>
      <Link href="/conta">Entrar</Link>
    </main>
  );
}
