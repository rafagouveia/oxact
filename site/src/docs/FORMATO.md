# Formato das páginas da documentação

Cada página é um arquivo `site/src/docs/<slug>.md`. O `node site/gerar.mjs`
converte para `site/docs/<slug>.html` (URL `/docs/<slug>`), com menu lateral,
sumário à direita, busca, anterior/próxima e realce de código. A ordem e os
grupos do menu ficam em `site/src/docs/menu.json`.

## Cabeçalho

O arquivo começa com um bloco de metadados:

```
---
titulo: Rotas e páginas
descricao: Como as pastas de app/ viram URLs, layouts e estados de carregamento.
---
```

`descricao` aparece abaixo do título e nos resultados da busca (uma frase).

Uma página que mudou de lugar deixa o arquivo antigo com `ponte: slug#ancora`
no cabeçalho e um parágrafo com o link. O gerador cria uma página que
redireciona para lá, fora do menu, da busca e do anterior/próxima.

## Markdown aceito

- Títulos: `##` (seções, entram no sumário) e `###` (subseções). Não use `#`:
  o título da página vem do cabeçalho.
- Parágrafos, **negrito**, *itálico*, `código`, [links](rotas) e listas com `-` ou `1.`.
  Links entre páginas usam só o slug: `[cache](cache)`, `[ISR](cache#isr)`.
- Tabelas no formato GitHub (`| a | b |` com a linha `|---|---|`).
- Blocos de código com linguagem e, opcionalmente, o nome do arquivo:

  ````
  ```tsx app/tarefas/page.tsx
  export default function Tarefas() { … }
  ```
  ````

  Linguagens com realce: `ts`, `tsx`, `js`, `bash`, `json`, `dockerfile`, `ini`, `text`.
  Em `bash`, linhas que começam com `$ ` aparecem como comando; as demais, como saída.

- Abas: blocos de código seguidos, entre `:::abas` e `:::`. O rótulo da aba é o
  nome do arquivo (ou a linguagem, se não houver nome):

  ````
  :::abas
  ```tsx app/page.tsx
  …
  ```
  ```ts app/page.server.ts
  …
  ```
  :::
  ````

- Abas de gerenciador de pacotes: `:::pm` com uma linha por comando, usando `npm`
  como referência. O gerador cria as abas npm, pnpm, yarn e bun, e a escolha do
  leitor vale para a página toda:

  ```
  :::pm
  npm run dev
  npm install
  npm run dev
  :::
  ```

- Destaques: `:::dica`, `:::aviso`, `:::perigo` ou `:::nota`, com um título
  opcional na mesma linha, terminando em `:::`:

  ```
  :::dica Rápido de verdade
  Páginas em cache saem do Rust sem tocar no V8.
  :::
  ```

- Passo a passo numerado e visual: `:::passos`, com cada passo começando em `### `:

  ```
  :::passos
  ### Crie o app
  texto e código…
  ### Rode em desenvolvimento
  …
  :::
  ```

- Cartões de navegação: `:::cartoes`, com uma linha por cartão no formato
  `- [Título](slug) Descrição curta.`

- Exemplos interativos (widgets): uma linha só com `<div data-widget="nome"></div>`.
  O conteúdo é montado pelo `assets/docs.js`. Widgets disponíveis:

  | Widget | Onde | O que faz |
  |---|---|---|
  | `ciclo` | introdução | Animação do caminho dev → build → produção, com clique em cada etapa. |
  | `arvore` | estrutura | Árvore de arquivos de um app; clicar num arquivo explica o papel dele e mostra um trecho. |
  | `rotas` | rotas | O leitor digita uma URL e vê qual `page.tsx` responde, os `params` e a cadeia de layouts. |
  | `fluxo-dados` | dados | Alterna entre "primeira visita (SSR)" e "navegação no cliente" e anima por onde os dados passam. |
  | `action` | actions | Simulador das 7 verificações do Rust antes da action: o leitor muda origem, login, tamanho, quantidade de chamadas e o texto, e vê onde a requisição para e qual status volta. |
  | `isr` | cache | Linha do tempo do ISR: botões "requisição", "avançar o relógio" e "revalidateTag", mostrando HIT/STALE/MISS. |
  | `fragmento` | cache | Página com partes marcadas: o que é renderizado a cada requisição e o que vem do `<Cached>`, com alternância "visitante/logado". |
  | `qual-cache` | desempenho | Perguntas de sim/não que levam à estratégia certa (ISR, `<Cached>`, `cache.wrap`, nenhum). |
  | `deploy` | deploy | Gerador de configuração: o leitor escolhe destino (VPS com systemd, Docker, Docker Compose), banco e proxy (Caddy, Nginx) e recebe os arquivos prontos. |
  | `config` | configuração | Tabela filtrável das variáveis de ambiente, com montagem de um `.env`. |
  | `sintomas` | depuração | Busca por sintoma ou status HTTP (403, 413, 422, 429, 500…) com causa e correção. |

## Estilo do texto

- Português do Brasil, direto e didático. Frases curtas. Explique o porquê em
  uma linha e mostre o código.
- Cada página começa com um parágrafo curto do que o leitor vai conseguir fazer.
- Prefira um exemplo completo e pequeno a vários fragmentos soltos.
- Nada de promessas vagas ("incrível", "poderoso"). Números só se vierem do
  benchmark ou do README.
- Tudo precisa corresponder ao código atual: confira nomes de funções, opções,
  flags e padrões no repositório antes de escrever.
