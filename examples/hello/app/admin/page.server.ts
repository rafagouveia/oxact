// A página não tem interação e sairia sem JS (detecção da Fase 12). Hidrata
// de propósito: dela, o link para /admin/financeiro navega no cliente e mostra
// o forbidden.tsx (403) sem recarregar (tests/smoke/access.mjs).
export const hydrate = true;
