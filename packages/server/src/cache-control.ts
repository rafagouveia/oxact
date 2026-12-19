/**
 * `Cache-Control` de uma página ISR para CDNs. O Rust serve a versão velha por
 * até 10× o `revalidate` (no mínimo 60 s) enquanto regenera; a janela do
 * `stale-while-revalidate` é o que sobra depois do `s-maxage` (RFC 5861 exige
 * o valor em segundos: sem ele as CDNs ignoram a diretiva).
 */
export function cacheControl(revalidate: number): string {
  const stale = Math.max(60, revalidate * 10) - revalidate;
  return `public, max-age=0, s-maxage=${revalidate}, stale-while-revalidate=${stale}`;
}
