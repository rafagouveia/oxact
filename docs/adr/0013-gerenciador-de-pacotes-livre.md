# ADR-0013: O app escolhe o gerenciador de pacotes; o Vite roda no Node ou no Bun

- Status: Aceito
- Data: 2026-11-20

## Contexto

O framework é desenvolvido num workspace pnpm, e o caminho para criar um app a
partir do clone (antes da publicação no npm) ligava as pastas dos pacotes
(`link:`). Os pacotes dependem uns dos outros com `workspace:*`, que só o pnpm
entende: com npm, yarn ou bun a instalação falhava. Além disso, o CLI chamava
`node` diretamente para rodar o Vite, então uma máquina só com Bun não
conseguia nem rodar o `dev`.

Testando com os quatro gerenciadores apareceu também um bug de publicação: o
`@oxact/vite` saía sem a pasta `shims/` (o build dos pacotes reescrevia
`files` como só `dist`). A versão do npm não funcionaria com nenhum deles.

## Decisão

1. Quem cria o app escolhe npm, pnpm, yarn ou bun. O `create-oxact`
   detecta qual o chamou (`npm_config_user_agent`, ou `--pm`) e mostra os
   comandos dele; com yarn, escreve `nodeLinker: node-modules`.
2. Modo clone: `node scripts/pack-local.mjs` gera os mesmos `.tgz` que o
   `pnpm publish` geraria (com `workspace:*` trocado pela versão e o binário da
   plataforma). `create-oxact --local <clone>` aponta o app para eles, com
   `overrides`/`resolutions` (npm, bun, yarn) e `pnpm-workspace.yaml` (pnpm).
   `--link` continua para quem desenvolve o framework (pnpm).
3. O CLI roda o Vite com `OXACT_JS_RUNTIME`, senão `node`, senão `bun`.
4. O workspace do framework continua em pnpm: é escolha de quem desenvolve o
   framework, não de quem o usa.

## Consequências

- Testado: npm 11, pnpm 12, yarn 1.22, yarn 4.18 e bun 1.3 instalam, rodam o
  `dev` e fazem o `build` de um app novo; com o Vite no Bun o `dev` hidrata.
- Yarn 1 no modo clone precisa de `--ignore-platform` (não pula os pacotes de
  binário das outras plataformas quando vêm de `.tgz`); com o npm de verdade,
  não.
- Yarn 4.12 não instala TypeScript 7 (o patch embutido dele espera arquivos do
  TypeScript 6); o 4.18 instala.

## Alternativas descartadas

- **Trocar `workspace:*` por `file:../router`** nos pacotes: só o npm e o pnpm
  resolvem `file:` dentro de um pacote ligado, e a publicação teria de reverter.
- **Exigir pnpm** de quem usa o framework: contraria a proposta.
