import { Cached, Link } from "@oxact/client";
import { Counter } from "../_components/counter";

export const metadata = { title: "Sobre", alternates: { canonical: "/sobre" } };

const STACK = ["Rust (axum, tokio)", "V8 embutido (deno_core)", "React 19", "Vite com Rolldown"];

export default function SobrePage() {
  return (
    <main>
      <h1 id="titulo">Sobre</h1>
      <p>Um binário Rust com o V8 embutido renderiza esta página.</p>
      <p>
        <Link href="/antigo">Link antigo (redireciona para cá)</Link>
      </p>
      {/* Cache de fragmento: o HTML vem do cache do Rust e hidrata no navegador. */}
      <Cached id="sobre:stack" ttl={300}>
        <section id="fragmento">
          <h2>Stack</h2>
          <ul>
            {STACK.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <Counter />
        </section>
      </Cached>
    </main>
  );
}
