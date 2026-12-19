# Oxact

Página de apresentação estática (HTML e CSS, sem dependências): a home (hero,
exemplo, benchmarks, "por dentro", vídeo e começar) e a documentação. Cores,
tipografia e regras de movimento: [DESIGN.md](DESIGN.md).

```
node site/gerar.mjs             # gera site/index.html e site/docs/*.html
node site/src/check.mjs          # verifica idiomas, tabelas, referências e legendas
```

- O site é bilíngue: português em `/` e `/docs/`, inglês em `/en/` e `/en/docs/`. Na
  primeira visita, sem âncora, segue o idioma do navegador; depois, a escolha no botão PT/EN.
- Página inicial: o modelo é `site/src/index.html`, com os textos em
  `site/src/i18n/home.json` (pt e en); o visual e o comportamento ficam em
  `assets/home.css` e `assets/home.js`. Gera `index.html` e `en/index.html`.
- Documentação em inglês: `site/src/docs/en/<slug>.md` e `site/src/docs/en/menu.json`.
- As tabelas SSR e RSC usam `src/interactive.json` na home e nas duas páginas de benchmarks. Cada linha contém nome, req/s, p99 em ms, RSS sob carga em MiB e JS externo inicial em bytes gzip 6. Preserve os marcadores `TABLE_SSR` e `TABLE_RSC` em parágrafos separados. Atualize também as datas, os cenários e os limites nos dois idiomas.
- Documentação (`/docs`): cada página é um Markdown em `site/src/docs/<slug>.md`,
  no formato descrito em [src/docs/FORMATO.md](src/docs/FORMATO.md); a ordem do
  menu fica em `src/docs/menu.json` e o layout em `src/docs/modelo.html`. O
  gerador cria `site/docs/<slug>.html`, o índice de busca (`docs/busca.json`) e
  o realce de código, sem dependências.
- Exemplos interativos da documentação: `assets/widgets.js` e `assets/widgets.css`,
  carregados só nas páginas com `<div data-widget>`.
- Teste local com URLs iguais às da Cloudflare (`/docs/rotas` sem `.html`):
  `npx wrangler dev` dentro de `site/`.
- Páginas fundidas deixam o slug antigo como ponte: um `.md` com `ponte: slug#ancora`
  no cabeçalho vira uma página que redireciona, fora do menu e da busca.
- As páginas usam os scripts do template, a CLI `oxact` e os pacotes `@oxact/*` do clone.
- O player usa controles nativos e legendas WebVTT. O worker serve intervalos de bytes para a busca no vídeo. O arquivo `.assetsignore` mantém os fontes e os scripts fora das rotas públicas.

## Filmes da demonstração

As versões finais em português e inglês demonstram uma aplicação de produção com dados fictícios. O player usa o MP4, a capa e as legendas WebVTT em `assets/video/`. A demonstração e a aplicação dos benchmarks usam cenários diferentes.
