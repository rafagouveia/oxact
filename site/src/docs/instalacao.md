---
titulo: Instalação
descricao: Compile a CLI do Oxact e gere um app local. Os pacotes do projeto ainda estão fora do npm.
---

## Requisitos

O repositório é privado.

Use Git, Rust 1.98 ou superior, Node 24+ e Corepack com pnpm. A aplicação usa TypeScript. O clone compila o servidor Rust para sua plataforma. Os alvos do empacotamento são Linux x64 ou arm64 com glibc e macOS arm64.

## Compile a CLI

Execute na raiz do clone privado. O PATH abaixo vale para este terminal.

```bash
$ cargo build --locked --release -p oxact-cli
$ export PATH="$PWD/target/release:$PATH"
$ oxact --version
```

## Pacotes locais

```bash
$ corepack pnpm install
$ node scripts/pack-local.mjs
```

O `scripts/pack-local.mjs` compila os pacotes TypeScript, copia o binário da sua
plataforma e gera os pacotes em `target/pacotes/`.

Depois, crie o app com o gerador do clone:

```bash
$ node "packages/create-oxact/bin/create.js" ../meu-app --local . --pm npm
$ cd ../meu-app
$ npm install
$ npm run dev
```

Abra `http://127.0.0.1:3000`. Encerre o servidor com Ctrl+C antes do build.

As opções do `create.js`:

| Opção | O que faz |
|---|---|
| `--local <clone>` | Usa os `.tgz` de `<clone>/target/pacotes`. Funciona com qualquer gerenciador. |
| `--link <clone>` | Liga as pastas `packages/` do clone. Edições no framework valem na hora. Só com pnpm. |
| `--pm <npm\|pnpm\|yarn\|bun>` | Escolhe o gerenciador. Sem ela, o gerador usa o que o chamou (ou npm). |

No modo `--local`, os pacotes dependem uns dos outros por versão, que ainda não
existe no npm. Por isso o gerador aponta cada gerenciador para os `.tgz`:
`overrides` e `resolutions` no `package.json` (npm, yarn e bun) e um
`pnpm-workspace.yaml` com `overrides` (pnpm).

:::nota Yarn 1
No modo `--local`, instale com `yarn install --ignore-platform`. Sem a flag, o
Yarn 1 não pula os pacotes de binário de outras plataformas.
:::

Se o gerador disser que não achou `target/pacotes`, rode
`node scripts/pack-local.mjs` no clone antes.

## O que o gerador cria

```text
meu-app/
├── app/
│   ├── layout.tsx         # layout raiz: renderiza <html> e o menu
│   ├── page.tsx           # / com um contador
│   ├── globals.css
│   ├── mural/
│   │   ├── page.tsx       # /mural
│   │   ├── page.server.ts # loader: lê os recados do cache
│   │   └── actions.ts     # "use server": deixarRecado
│   └── sobre/
│       ├── page.tsx       # /sobre
│       └── page.server.ts # hydrate = false: só HTML e CSS
├── vite.config.ts         # react() + oxact()
├── tsconfig.json
├── package.json
├── README.md
└── .gitignore             # node_modules/, dist/, *.db*
```

O `package.json` traz quatro scripts:

| Script | Comando | O que faz |
|---|---|---|
| `dev` | `npm run dev` | Servidor de desenvolvimento com HMR em http://127.0.0.1:3000 |
| `build` | `npm run build` | Build de produção em `dist/` |
| `build:binary` | `npm run build:binary` | Build mais um executável com tudo embutido |
| `start` | `npm start` | Serve o `dist/` |

A pasta precisa não existir ou estar vazia. O nome do pacote vem do nome da
pasta.

## Yarn 2+ e `nodeLinker`

O CLI roda o Vite a partir de `node_modules/vite`. O Plug'n'Play do Yarn 2+ não
cria essa pasta. Por isso, quando você cria o app com o Yarn, o gerador escreve
um `.yarnrc.yml`:

```text .yarnrc.yml
nodeLinker: node-modules
```

Se você trocar para o Yarn depois, crie esse arquivo antes do `yarn install`.
