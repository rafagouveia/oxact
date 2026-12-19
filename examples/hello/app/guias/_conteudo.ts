// Conteúdo fixo dos guias: as páginas saem pré-renderizadas no build (SSG).
export const GUIAS: Record<string, { titulo: string; resumo: string }> = {
  rotas: { titulo: "Rotas", resumo: "Pastas em app/ viram URLs; [id] e [...slug] são parâmetros." },
  cache: { titulo: "Cache e ISR", resumo: "HIT, STALE e MISS no header x-oxact-cache." },
  deploy: { titulo: "Deploy", resumo: "Um executável só: ./app." },
};
