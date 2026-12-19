"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

export function Busca() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const q = String(new FormData(event.currentTarget).get("q") ?? "");
        router.push(`${pathname}?q=${encodeURIComponent(q)}`);
      }}
    >
      <input name="q" defaultValue={params.get("q") ?? ""} aria-label="Buscar" />
      <button type="submit">Buscar</button>
    </form>
  );
}
