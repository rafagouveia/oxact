# Benchmark comparativo de SSR

- Data: 2026-11-22T05:12Z
- CPU: AMD Ryzen 7 5700X3D 8-Core Processor (16 threads), load average no início: 1.85 3.81 4.06, no fim: 26.50 20.65 15.09
- Carga: 64 conexões keep-alive, 5s (+3s de aquecimento), gerador na mesma máquina
- 3 rodadas intercaladas de todos os alvos; cada linha é a medição mediana
- Node v24.18.0, Bun 1.3.14
- Frameworks com a configuração de produção padrão; vários núcleos = cluster do Node (como pm2) ou `reusePort` no Bun

## Página pesada (tabela de 300 linhas, SSR a cada requisição)

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact (--compression off) · 1 núcleo | 734 | 83,01 | 158,85 | 78,0 | 0 |
| oxact · 1 núcleo | 731 | 83,78 | 158,59 | 78,0 | 0 |
| React Router 8 · 1 núcleo | 354 | 173,06 | 1.060,86 | 81,1 | 0 |
| Node puro (react-dom/server) · 1 núcleo | 353 | 124,48 | 2.967,55 | 77,7 | 0 |
| Bun puro (react-dom/server) · 1 núcleo | 148 | 427,01 | 440,06 | 77,7 | 0 |
| oxact (rsc: true) · 1 núcleo | 109 | 519,68 | 954,37 | 78,0 | 0 |
| Vinext 1.4 · 1 núcleo | 68 | 474,37 | 5.353,47 | 271,4 | 0 |
| Next.js 16 · 1 núcleo | 67 | 591,36 | 5.390,34 | 267,1 | 0 |
| oxact · 16 núcleos | 3.736 | 16,37 | 40,96 | 78,0 | 0 |
| oxact (--compression off) · 16 núcleos | 3.658 | 16,16 | 49,57 | 78,0 | 0 |
| Node puro (react-dom/server) · 16 núcleos | 2.477 | 24,88 | 57,12 | 77,7 | 0 |
| React Router 8 · 16 núcleos | 2.063 | 29,36 | 72,70 | 81,1 | 0 |
| Bun puro (react-dom/server) · 16 núcleos | 1.188 | 52,22 | 124,80 | 77,7 | 0 |
| oxact (rsc: true) · 16 núcleos | 667 | 89,41 | 213,12 | 78,0 | 0 |
| Vinext 1.4 · 16 núcleos | 497 | 114,43 | 284,93 | 271,4 | 0 |
| Next.js 16 · 16 núcleos | 392 | 157,95 | 362,50 | 267,1 | 0 |

## Página leve (custo fixo do framework)

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| Bun puro (react-dom/server) · 1 núcleo | 28.504 | 2,21 | 3,21 | 0,2 | 0 |
| oxact (--compression off) · 1 núcleo | 27.135 | 2,18 | 5,17 | 0,5 | 0 |
| oxact · 1 núcleo | 26.138 | 2,28 | 4,52 | 0,5 | 0 |
| Node puro (react-dom/server) · 1 núcleo | 12.686 | 4,21 | 23,12 | 0,2 | 0 |
| oxact (rsc: true) · 1 núcleo | 4.205 | 14,39 | 30,40 | 0,5 | 0 |
| React Router 8 · 1 núcleo | 1.855 | 30,66 | 85,38 | 4,0 | 0 |
| Next.js 16 · 1 núcleo | 704 | 88,38 | 158,85 | 5,0 | 0 |
| Vinext 1.4 · 1 núcleo | 645 | 89,28 | 331,77 | 8,7 | 0 |
| Bun puro (react-dom/server) · 16 núcleos | 148.347 | 0,36 | 1,68 | 0,2 | 0 |
| oxact (--compression off) · 16 núcleos | 115.844 | 0,49 | 2,04 | 0,5 | 0 |
| oxact · 16 núcleos | 112.857 | 0,50 | 2,22 | 0,5 | 0 |
| Node puro (react-dom/server) · 16 núcleos | 93.221 | 0,56 | 2,82 | 0,2 | 0 |
| oxact (rsc: true) · 16 núcleos | 29.754 | 1,65 | 12,27 | 0,5 | 0 |
| React Router 8 · 16 núcleos | 13.549 | 4,00 | 17,17 | 4,0 | 0 |
| Vinext 1.4 · 16 núcleos | 5.092 | 10,72 | 36,19 | 8,7 | 0 |
| Next.js 16 · 16 núcleos | 5.051 | 10,73 | 44,90 | 5,0 | 0 |

## Página pesada em cache (ISR)

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact (rsc: true) · 1 núcleo | 34.115 | 1,86 | 2,20 | 78,0 | 0 |
| oxact · 1 núcleo | 32.888 | 1,87 | 2,96 | 78,0 | 0 |
| Vinext 1.4 · 1 núcleo | 1.173 | 40,96 | 115,90 | 271,5 | 0 |
| Next.js 16 · 1 núcleo | 755 | 76,61 | 457,47 | 267,7 | 0 |
| oxact (rsc: true) · 16 núcleos | 139.558 | 0,33 | 2,26 | 78,0 | 0 |
| oxact · 16 núcleos | 139.169 | 0,33 | 2,29 | 78,0 | 0 |
| Vinext 1.4 · 16 núcleos | 6.602 | 7,79 | 37,92 | 271,5 | 0 |
| Next.js 16 · 16 núcleos | 6.495 | 8,57 | 30,77 | 267,7 | 0 |

## Página pesada com a tabela em cache de fragmento (<Cached>), página renderizada a cada requisição

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact · 1 núcleo | 6.428 | 9,50 | 16,89 | 79,2 | 0 |
| oxact · 16 núcleos | 28.565 | 2,02 | 7,06 | 79,2 | 0 |

## Página pesada com o Accept-Encoding de um navegador (gzip, deflate, br, zstd)

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact (--compression off) · 1 núcleo | 727 | 83,78 | 158,85 | 78,0 | 0 |
| oxact · 1 núcleo | 567 | 106,75 | 177,92 | 3,7 | 0 |
| Node puro (react-dom/server) · 1 núcleo | 367 | 120,38 | 2.709,50 | 77,7 | 0 |
| React Router 8 · 1 núcleo | 172 | 363,52 | 460,03 | 5,3 | 0 |
| Bun puro (react-dom/server) · 1 núcleo | 150 | 426,50 | 433,41 | 77,7 | 0 |
| oxact (rsc: true) · 1 núcleo | 103 | 562,69 | 970,75 | 3,7 | 0 |
| Next.js 16 · 1 núcleo | 62 | 971,77 | 2.654,21 | 15,9 | 0 |
| Vinext 1.4 · 1 núcleo | 62 | 837,63 | 4.837,38 | 13,8 | 0 |
| oxact (--compression off) · 16 núcleos | 3.748 | 16,56 | 39,77 | 78,0 | 0 |
| oxact · 16 núcleos | 3.264 | 18,83 | 40,86 | 3,7 | 0 |
| Node puro (react-dom/server) · 16 núcleos | 2.557 | 23,55 | 55,17 | 77,7 | 0 |
| React Router 8 · 16 núcleos | 1.421 | 41,95 | 99,33 | 5,3 | 0 |
| Bun puro (react-dom/server) · 16 núcleos | 1.191 | 50,14 | 141,18 | 77,7 | 0 |
| oxact (rsc: true) · 16 núcleos | 636 | 97,86 | 210,69 | 3,7 | 0 |
| Vinext 1.4 · 16 núcleos | 511 | 122,30 | 220,16 | 13,8 | 0 |
| Next.js 16 · 16 núcleos | 398 | 158,34 | 316,93 | 15,9 | 0 |

## Página leve com o Accept-Encoding de um navegador

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| Bun puro (react-dom/server) · 1 núcleo | 28.321 | 2,22 | 2,82 | 0,2 | 0 |
| oxact (--compression off) · 1 núcleo | 27.619 | 2,15 | 5,13 | 0,5 | 0 |
| oxact · 1 núcleo | 26.054 | 2,29 | 4,24 | 0,5 | 0 |
| Node puro (react-dom/server) · 1 núcleo | 12.391 | 4,42 | 23,60 | 0,2 | 0 |
| oxact (rsc: true) · 1 núcleo | 4.362 | 13,95 | 28,75 | 0,5 | 0 |
| Next.js 16 · 1 núcleo | 623 | 99,71 | 165,12 | 1,8 | 0 |
| React Router 8 · 1 núcleo | 468 | 137,09 | 207,49 | 1,5 | 0 |
| Vinext 1.4 · 1 núcleo | 349 | 173,31 | 299,77 | 2,4 | 0 |
| Bun puro (react-dom/server) · 16 núcleos | 150.631 | 0,35 | 1,68 | 0,2 | 0 |
| oxact (--compression off) · 16 núcleos | 114.605 | 0,50 | 2,02 | 0,5 | 0 |
| oxact · 16 núcleos | 106.803 | 0,50 | 2,81 | 0,5 | 0 |
| Node puro (react-dom/server) · 16 núcleos | 91.207 | 0,57 | 2,90 | 0,2 | 0 |
| oxact (rsc: true) · 16 núcleos | 31.454 | 1,54 | 11,18 | 0,5 | 0 |
| React Router 8 · 16 núcleos | 6.005 | 9,65 | 27,87 | 1,5 | 0 |
| Next.js 16 · 16 núcleos | 4.162 | 13,72 | 40,77 | 1,8 | 0 |
| Vinext 1.4 · 16 núcleos | 3.408 | 17,05 | 47,58 | 2,4 | 0 |

## Página pesada pedindo zstd

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact · 1 núcleo | 679 | 89,86 | 150,14 | 4,9 | 0 |
| oxact · 16 núcleos | 3.585 | 16,70 | 45,76 | 4,9 | 0 |

## Página pesada pedindo gzip

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact · 1 núcleo | 678 | 87,87 | 155,13 | 9,6 | 0 |
| oxact · 16 núcleos | 3.669 | 15,63 | 54,46 | 9,6 | 0 |

## Payload RSC (Flight) da página pesada, o que a navegação no cliente pede

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact (rsc: true) · 1 núcleo | 176 | 360,45 | 602,11 | 156,2 | 0 |
| Vinext 1.4 · 1 núcleo | 125 | 341,50 | 5.435,39 | 161,0 | 0 |
| Next.js 16 · 1 núcleo | 120 | 323,33 | 5.480,45 | 157,8 | 0 |
| oxact (rsc: true) · 16 núcleos | 1.124 | 54,21 | 137,34 | 156,2 | 0 |
| Vinext 1.4 · 16 núcleos | 1.039 | 56,67 | 150,40 | 161,0 | 0 |
| Next.js 16 · 16 núcleos | 740 | 56,45 | 250,11 | 157,8 | 0 |

## Payload RSC (Flight) da página leve

| Alvo | req/s | p50 (ms) | p99 (ms) | KB/resp | erros |
|---|---:|---:|---:|---:|---:|
| oxact (rsc: true) · 1 núcleo | 9.348 | 5,66 | 15,51 | 1,2 | 0 |
| Next.js 16 · 1 núcleo | 1.185 | 44,73 | 126,08 | 3,1 | 0 |
| Vinext 1.4 · 1 núcleo | 1.000 | 54,17 | 133,50 | 6,1 | 0 |
| oxact (rsc: true) · 16 núcleos | 55.903 | 0,93 | 6,71 | 1,2 | 0 |
| Next.js 16 · 16 núcleos | 9.398 | 5,51 | 31,33 | 3,1 | 0 |
| Vinext 1.4 · 16 núcleos | 8.253 | 6,56 | 27,04 | 6,1 | 0 |

## oxact em relação aos outros (req/s)

| oxact | Cenário | Núcleos | vs Next.js | vs Vinext | vs React Router | vs Node puro | vs Bun puro |
|---|---|---:|---:|---:|---:|---:|---:|
| SSR | pesada | 1 | 10,91× | 10,75× | 2,06× | 2,07× | 4,94× |
| SSR | pesada | 16 | 9,53× | 7,52× | 1,81× | 1,51× | 3,14× |
| SSR | leve | 1 | 37,13× | 40,52× | 14,09× | 2,06× | 0,92× |
| SSR | leve | 16 | 22,34× | 22,16× | 8,33× | 1,21× | 0,76× |
| SSR | cache | 1 | 43,56× | 28,04× | — | — | — |
| SSR | cache | 16 | 21,43× | 21,08× | — | — | — |
| SSR | pesada-navegador | 1 | 9,15× | 9,15× | 3,30× | 1,54× | 3,78× |
| SSR | pesada-navegador | 16 | 8,20× | 6,39× | 2,30× | 1,28× | 2,74× |
| SSR | leve-navegador | 1 | 41,82× | 74,65× | 55,67× | 2,10× | 0,92× |
| SSR | leve-navegador | 16 | 25,66× | 31,34× | 17,79× | 1,17× | 0,71× |
| RSC | pesada | 1 | 1,63× | 1,60× | 0,31× | 0,31× | 0,74× |
| RSC | pesada | 16 | 1,70× | 1,34× | 0,32× | 0,27× | 0,56× |
| RSC | leve | 1 | 5,97× | 6,52× | 2,27× | 0,33× | 0,15× |
| RSC | leve | 16 | 5,89× | 5,84× | 2,20× | 0,32× | 0,20× |
| RSC | cache | 1 | 45,19× | 29,08× | — | — | — |
| RSC | cache | 16 | 21,49× | 21,14× | — | — | — |
| RSC | pesada-navegador | 1 | 1,66× | 1,66× | 0,60× | 0,28× | 0,69× |
| RSC | pesada-navegador | 16 | 1,60× | 1,24× | 0,45× | 0,25× | 0,53× |
| RSC | leve-navegador | 1 | 7,00× | 12,50× | 9,32× | 0,35× | 0,15× |
| RSC | leve-navegador | 16 | 7,56× | 9,23× | 5,24× | 0,34× | 0,21× |
| RSC | flight-pesada | 1 | 1,47× | 1,41× | — | — | — |
| RSC | flight-pesada | 16 | 1,52× | 1,08× | — | — | — |
| RSC | flight-leve | 1 | 7,89× | 9,35× | — | — | — |
| RSC | flight-leve | 16 | 5,95× | 6,77× | — | — | — |

## Recursos

| Alvo | subida até o 1º 200 (ms) | memória após carga (MB) |
|---|---:|---:|
| Bun puro (react-dom/server) · 1 núcleo | 101 | 144 |
| oxact · 1 núcleo | 73 | 149 |
| oxact (--compression off) · 1 núcleo | 71 | 149 |
| oxact (rsc: true) · 1 núcleo | 99 | 176 |
| Node puro (react-dom/server) · 1 núcleo | 108 | 226 |
| React Router 8 · 1 núcleo | 263 | 296 |
| Next.js 16 · 1 núcleo | 476 | 452 |
| Vinext 1.4 · 1 núcleo | 440 | 493 |
| oxact · 16 núcleos | 88 | 920 |
| oxact (--compression off) · 16 núcleos | 88 | 928 |
| Bun puro (react-dom/server) · 16 núcleos | 142 | 1.261 |
| oxact (rsc: true) · 16 núcleos | 106 | 1.543 |
| Node puro (react-dom/server) · 16 núcleos | 235 | 2.664 |
| React Router 8 · 16 núcleos | 452 | 4.035 |
| Vinext 1.4 · 16 núcleos | 712 | 5.607 |
| Next.js 16 · 16 núcleos | 708 | 6.032 |

## Bytes por rota (o que o navegador baixa)

Medido em 2026-11-22T05:53Z (Google Chrome for Testing 153.0.8010.12). gzip 9 e brotli 11 calculados sobre o corpo cru. KB.

| Rota | Alvo | HTML br | JS (arquivos) | JS br | JS inline no HTML | CSS br |
|---|---|---:|---:|---:|---:|---:|
| /leve | oxact | 0,3 | 0 | 0,0 | 0,2 | 0,0 |
| / | oxact | 2,7 | 0 | 0,0 | 0,2 | 0,0 |
| /interativa | oxact | 0,9 | 3 | 65,3 | 0,0 | 0,0 |
| /imagem | oxact | 0,5 | 0 | 0,0 | 0,2 | 0,0 |
| /leve | oxact (rsc: true) | 0,3 | 0 | 0,0 | 0,2 | 0,0 |
| / | oxact (rsc: true) | 2,7 | 0 | 0,0 | 0,2 | 0,0 |
| /interativa | oxact (rsc: true) | 0,9 | 2 | 64,7 | 1,8 | 0,6 |
| /leve | Next.js 16 | 1,4 | 5 | 112,4 | 4,1 | 0,0 |
| / | Next.js 16 | 8,1 | 5 | 112,4 | 188,6 | 0,0 |
| /interativa | Next.js 16 | 1,5 | 6 | 112,7 | 4,4 | 0,6 |
| /imagem | Next.js 16 | 1,9 | 6 | 117,4 | 4,8 | 0,0 |
| /leve | Vinext 1.4 | 1,9 | 6 | 117,1 | 7,6 | 0,0 |
| / | Vinext 1.4 | 8,5 | 6 | 117,1 | 192,7 | 0,0 |
| /interativa | Vinext 1.4 | 2,0 | 7 | 117,4 | 8,0 | 0,6 |
| /imagem | Vinext 1.4 | 2,1 | 7 | 129,9 | 7,9 | 0,0 |

| Imagem /imagem (1280×800) | formato baixado | KB baixados | 1ª resposta (ms) | do cache (ms) |
|---|---|---:|---:|---:|
| oxact | image/avif (w=828) | 11,9 | 1,6 | 1,48 |
| Next.js 16 | image/webp (w=828) | 42,9 | 170,0 | 2,24 |
| Vinext 1.4 | image/png (w=828) | 7.126,2 | 24,5 | 15,39 |

## PPR e streaming (shell pesado, buraco de 50 ms)

| Alvo | Cenário | Modo | TTFB p50 | TTFB p99 | Completo p50 | req/s | CPU/req (ms) |
|---|---|---|---:|---:|---:|---:|---:|
| oxact | isr | serie | 0,08 | 0,20 | 0,1 | — | — |
| oxact | isr | serie-sem-compressao | 0,10 | 0,18 | 0,1 | — | — |
| oxact | isr | 16conn | 0,89 | 1,97 | 0,9 | 16.155 | 0,03 |
| oxact | ppr | serie | 0,58 | 2,62 | 51,0 | — | — |
| oxact | ppr | serie-sem-compressao | 0,16 | 0,61 | 51,4 | — | — |
| oxact | ppr | 16conn | 0,67 | 6,25 | 52,4 | 302 | 0,70 |
| next | ssr | serie | 15,25 | 51,83 | 56,6 | — | — |
| next | ssr | serie-sem-compressao | 13,72 | 55,37 | 55,8 | — | — |
| next | ssr | 16conn | 118,92 | 341,66 | 265,1 | 58 | 17,16 |
| next | ppr | serie | 1,59 | 12,23 | 59,0 | — | — |
| next | ppr | serie-sem-compressao | 1,16 | 3,57 | 57,9 | — | — |
| next | ppr | 16conn | 28,87 | 168,82 | 235,8 | 66 | 14,94 |
| vinext | ssr | serie | 13,03 | 42,66 | 57,0 | — | — |
| vinext | ssr | serie-sem-compressao | 12,43 | 27,61 | 57,0 | — | — |
| vinext | ssr | 16conn | 92,21 | 310,75 | 237,9 | 65 | 15,35 |
| oxact | ssr | serie | 2,03 | 4,78 | 53,2 | — | — |
| oxact | ssr | serie-sem-compressao | 1,64 | 2,85 | 52,9 | — | — |
| oxact | ssr | 16conn | 2,02 | 19,91 | 52,8 | 298 | 2,12 |

## WebSocket e SSE (só oxact, 1 isolate)

- 10.000 conexões paradas: 16,4 KiB cada, 1.619 aberturas/s, 20/20 da amostra responderam
- Eco: 61.232 mensagens/s (CPU do servidor 104%)
- Fan-out: 846.284 entregas/s para 1.000 inscritos (CPU 98%)
- SSE: 460.543 eventos/s para 64 clientes (CPU 44%)

## Como ler

- Linhas de 1 núcleo: cada servidor preso a uma CPU (CPU 0 (gerador em 1,2,3,4,5,6,7,9,10,11,12,13,14,15)), com todas as suas threads (HTTP, GC, libuv).
- Next.js e Vinext usam o App Router (Server Components); o comparável no oxact é o `oxact (rsc: true)`. O `oxact` padrão é SSR com hidratação, sem Flight.
- Node e Bun puros só chamam `react-dom/server`: sem roteador, sem hidratação, sem JS no cliente.
  São o teto do que o runtime JS faz sozinho, não frameworks.
- O React Router usa o `react-router-serve` padrão, que registra cada requisição no log.
- O gerador de carga divide a CPU com os servidores; compare as razões, não os absolutos.
- Reproduza com `benchmarks/run.sh`.
