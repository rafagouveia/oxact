import Link from "next/link";

export const metadata = { title: "Galeria" };

export default function Galeria() {
  return (
    <>
      <h1 id="galeria">Galeria</h1>
      <ul>
        {[1, 2, 3].map((id) => (
          <li key={id}>
            <Link href={`/galeria/foto/${id}`} id={`foto-${id}`}>
              Foto {id}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
