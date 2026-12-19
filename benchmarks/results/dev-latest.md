# Benchmark do ciclo de dev e deploy

2026-11-22 06:04 UTC · AMD Ryzen 7 5700X3D 8-Core Processor (16 threads, 23 GiB) · Linux 7.0.0-43-generic · commit c49b1db

Node v24.18.0 · pnpm 12.21.0 · oxact 0.0.0 · Next.js 16.4.6 · Vinext 1.4.6 · React Router 8.5.1 · Vite 8.3.8 · React 19.3.1 · Google Chrome for Testing 153.0.8010.12

Carga média (1/5/15 min): 1.67 3.12 7.72 no início, 2.04 2.72 6.83 no fim. 3 rodadas intercaladas (HMR: 10 edições). Mediana (mín–máx).

| Métrica | oxact | oxact --binary | Next.js | Vinext | React Router |
|---|---:|---:|---:|---:|---:|
| Build de produção limpo | 1,33 s (1,33 s–1,34 s) | 1,43 s (1,41 s–1,44 s) | 3,28 s (3,23 s–3,28 s) | 2,26 s (2,21 s–2,38 s) | 587 ms (577 ms–598 ms) |
| Rebuild depois de mudar uma linha | 1,34 s (1,34 s–1,35 s) | 1,41 s (1,41 s–1,43 s) | 1,79 s (1,78 s–1,81 s) | 2,32 s (2,32 s–2,32 s) | 587 ms (576 ms–592 ms) |
| Dev: subida até o 1º 200 em / (caches de dev apagados) | 908 ms (902 ms–922 ms) | — | 1,96 s (1,94 s–2,04 s) | 1,99 s (1,99 s–1,99 s) | 863 ms (844 ms–864 ms) |
| Dev: subida até o 1º 200 em / (caches de dev mantidos) | 818 ms (814 ms–822 ms) | — | 1,97 s (1,94 s–1,99 s) | 1,93 s (1,92 s–1,95 s) | 820 ms (795 ms–826 ms) |
| Dev: subida até a página hidratada no navegador (caches apagados) | 1,17 s (1,17 s–1,26 s) | — | 2,52 s (2,51 s–2,63 s) | 2,83 s (2,83 s–2,84 s) | 1,19 s (1,18 s–1,20 s) |
| Dev: subida até a página hidratada no navegador (caches mantidos) | 1,08 s (1,07 s–1,09 s) | — | 2,53 s (2,53 s–2,56 s) | 2,76 s (2,76 s–2,78 s) | 1,14 s (1,11 s–1,15 s) |
| HMR: gravação do arquivo → tela atualizada | 72 ms (50 ms–86 ms) | — | 296 ms (278 ms–311 ms) | 391 ms (379 ms–416 ms) | 68 ms (63 ms–158 ms) |
| Artefato de deploy: tamanho | 115,4 MB | — | 46,2 MB | 72,4 MB | 15,7 MB |
| Artefato de deploy: arquivos | 1 | — | 1308 | 3143 | 1313 |
| Artefato de deploy: pacote (zstd) | 48,6 MB | — | 18,8 MB | 25,4 MB | 2,6 MB |
| Deploy: build limpo | 1,41 s (1,40 s–1,41 s) | — | 3,22 s (3,21 s–3,28 s) | 2,23 s (2,23 s–2,29 s) | 588 ms (580 ms–591 ms) |
| Deploy: montar o artefato | 0 ms (0 ms–0 ms) | — | 76 ms (76 ms–77 ms) | 155 ms (152 ms–160 ms) | 139 ms (130 ms–792 ms) |
| Deploy: empacotar (tar) | 171 ms (162 ms–171 ms) | — | 84 ms (82 ms–85 ms) | 113 ms (112 ms–116 ms) | 55 ms (55 ms–109 ms) |
| Deploy: extrair numa pasta limpa | 120 ms (119 ms–121 ms) | — | 89 ms (88 ms–90 ms) | 154 ms (153 ms–156 ms) | 71 ms (68 ms–73 ms) |
| Deploy: iniciar até o 1º 200 | 87 ms (85 ms–89 ms) | — | 363 ms (358 ms–365 ms) | 226 ms (226 ms–242 ms) | 221 ms (220 ms–221 ms) |
| Deploy: total sem o build (montar + tar + extrair + iniciar) | 377 ms (366 ms–381 ms) | — | 612 ms (607 ms–612 ms) | 648 ms (647 ms–669 ms) | 486 ms (476 ms–1,19 s) |
| Deploy: total com o build | 1,78 s (1,77 s–1,79 s) | — | 3,84 s (3,82 s–3,89 s) | 2,88 s (2,88 s–2,96 s) | 1,07 s (1,06 s–1,78 s) |

Nas linhas de deploy e artefato, "oxact" é o executável de `build --binary`.

## Artefatos de deploy

- **oxact**: executável único gerado por `oxact build --binary` (sem Node no servidor). 115.4 MB em 1 arquivo; 48.6 MB empacotado (zstd).
- **Next.js**: `output: "standalone"` (.next/standalone com o node_modules mínimo rastreado) + .next/static copiado para dentro, como na documentação do Next; precisa de Node no servidor. 46.2 MB em 1308 arquivos e 32 links simbólicos; 18.8 MB empacotado (zstd).
- **Vinext**: `output: "standalone"` do vinext (dist/standalone com server.js, o build e o node_modules de produção), servido com `node server.js`; precisa de Node no servidor. 72.4 MB em 3143 arquivos; 25.4 MB empacotado (zstd).
- **React Router**: build/ + package.json + node_modules só de produção (`pnpm deploy --prod`, do store local, sem rede); servido com `react-router-serve`; precisa de Node no servidor. 15.7 MB em 1313 arquivos e 252 links simbólicos; 2.6 MB empacotado (zstd).

## HMR

- **oxact**: mediana 72 ms, p95 86 ms, mín 50, máx 86; recargas completas: 0; erros no console: 0.
- **Next.js**: mediana 295.5 ms, p95 311 ms, mín 278, máx 311; recargas completas: 0; erros no console: 0.
- **Vinext**: mediana 391 ms, p95 416 ms, mín 379, máx 416; recargas completas: 0; erros no console: 0.
- **React Router**: mediana 67.5 ms, p95 158 ms, mín 63, máx 158; recargas completas: 0; erros no console: 0.
