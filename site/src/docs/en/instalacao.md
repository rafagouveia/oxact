---
titulo: Installation
descricao: Build the Oxact CLI and create a local app. Project packages are not yet on npm.
---

## Requirements

Repository access is required to clone Oxact.

Use Git, Rust 1.98 or later, Node 24+ and Corepack with pnpm. App code is TypeScript. The clone builds the Rust server for your platform. Packaging targets Linux x64 or arm64 with glibc and macOS arm64.

## Build the CLI

Run from the private checkout. Add the release directory to your PATH for this terminal session.

```bash
$ cargo build --locked --release -p oxact-cli
$ export PATH="$PWD/target/release:$PATH"
$ oxact --version
```

## Local packages

```bash
$ corepack pnpm install
$ node scripts/pack-local.mjs
```

`scripts/pack-local.mjs` compiles the TypeScript packages, copies the binary
for your platform and writes the packages to `target/pacotes/`.

Then create the app with the clone's generator:

```bash
$ node "packages/create-oxact/bin/create.js" ../meu-app --local . --pm npm
$ cd ../meu-app
$ npm install
$ npm run dev
```

Open `http://127.0.0.1:3000`. Stop the server with Ctrl+C before building.

The `create.js` options:

| Option | What it does |
|---|---|
| `--local <clone>` | Uses the `.tgz` files from `<clone>/target/pacotes`. Works with any package manager. |
| `--link <clone>` | Links the clone's `packages/` folders. Changes to the framework apply immediately. pnpm only. |
| `--pm <npm\|pnpm\|yarn\|bun>` | Picks the package manager. Without it, the generator uses the one that invoked it (or npm). |

In `--local` mode, the packages depend on each other by version, and that
version doesn't exist on npm yet. So the generator points each package manager
at the `.tgz` files: `overrides` and `resolutions` in `package.json` (npm, yarn
and bun) and a `pnpm-workspace.yaml` with `overrides` (pnpm).

:::nota Yarn 1
In `--local` mode, install with `yarn install --ignore-platform`. Without the
flag, Yarn 1 doesn't skip the binary packages for other platforms.
:::

If the generator says it couldn't find `target/pacotes`, run
`node scripts/pack-local.mjs` in the clone first.

## What the generator creates

```text
meu-app/
├── app/
│   ├── layout.tsx         # root layout: renders <html> and the menu
│   ├── page.tsx           # / with a counter
│   ├── globals.css
│   ├── mural/
│   │   ├── page.tsx       # /mural
│   │   ├── page.server.ts # loader: reads the notes from the cache
│   │   └── actions.ts     # "use server": deixarRecado
│   └── sobre/
│       ├── page.tsx       # /sobre
│       └── page.server.ts # hydrate = false: HTML and CSS only
├── vite.config.ts         # react() + oxact()
├── tsconfig.json
├── package.json
├── README.md
└── .gitignore             # node_modules/, dist/, *.db*
```

`package.json` comes with four scripts:

| Script | Command | What it does |
|---|---|---|
| `dev` | `npm run dev` | Development server with HMR at http://127.0.0.1:3000 |
| `build` | `npm run build` | Production build in `dist/` |
| `build:binary` | `npm run build:binary` | Build plus an executable with everything embedded |
| `start` | `npm start` | Serves `dist/` |

The folder must not exist or must be empty. The package name comes from the
folder name.

## Yarn 2+ and `nodeLinker`

The CLI runs Vite from `node_modules/vite`. Yarn 2+'s Plug'n'Play doesn't
create that folder. That's why, when you create the app with Yarn, the
generator writes a `.yarnrc.yml`:

```text .yarnrc.yml
nodeLinker: node-modules
```

If you switch to Yarn later, create this file before running `yarn install`.
