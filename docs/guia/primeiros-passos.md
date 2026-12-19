# Primeiros passos

O Oxact ainda não está no npm. Use o clone privado, Rust 1.98+, Node 24+ e Corepack. Na raiz do repositório execute

```bash
cargo build --locked --release -p oxact-cli
corepack pnpm install --frozen-lockfile
node scripts/pack-local.mjs
node packages/create-oxact/bin/create.js ../meu-app --local . --pm npm
cd ../meu-app
npm install
npm run dev
```

O gerador também aceita `--pm pnpm`, `--pm yarn` e `--pm bun`. Use o mesmo gerenciador na instalação e na execução.

Abra http://127.0.0.1:3000. Edite `app/page.tsx`: a tela atualiza na hora
(Fast Refresh) sem perder o estado. Editar código de servidor (loaders, actions)
também vale na próxima requisição, sem reiniciar nada.

## Estrutura

```
meu-app/
├── app/
│   ├── layout.tsx        # obrigatório: renderiza <html>
│   ├── page.tsx          # /
│   ├── globals.css
│   ├── mural/
│   │   ├── page.tsx      # /mural (componente)
│   │   ├── page.server.ts# loader, cache, hydrate (só no servidor)
│   │   └── actions.ts    # "use server"
│   └── sobre/page.tsx    # /sobre
├── vite.config.ts        # react() + oxact()
└── package.json
```

## Comandos

| Comando | O que faz |
|---|---|
| `oxact dev` | Servidor de desenvolvimento com HMR |
| `oxact build` | Build de produção em `dist/` (Vite + snapshot do V8 + brotli/gzip) |
| `oxact build --binary dist/app` | Idem, mais um executável com tudo embutido |
| `oxact start` | Serve `dist/` |

## Atualizar um aplicativo existente

Antes de atualizar, guarde o executável anterior e uma cópia da configuração. Defina as variáveis com o prefixo `OXACT_`, inclusive `OXACT_SECRET` e as chaves anteriores, mantendo os valores no gestor de segredos. Mantenha `DATABASE_URL` e os volumes persistentes. O protocolo de assinatura dos cookies de sessão e de prévia permanece na versão 1. Para preservar a preferência de idioma, configure `i18n.cookie` com o nome que a aplicação já usa.

Revise os imports `@oxact/*`, o plugin `oxact()`, `oxact.config.ts`, os scripts e as regras do proxy para `/_oxact/` e `x-oxact-*`. Atualize os filtros de telemetria. Recompile cliente e servidor juntos e faça a troca com as rotas de cada versão isoladas. O cache em disco padrão usa `.oxact/cache` em instalações novas. Se a pasta do protocolo v1 já existe, o servidor a reutiliza. Preserve também o prefixo Redis. As revogações persistidas usam esses espaços de armazenamento. Preserve os diretórios anteriores até validar login, autorização, gravações, navegação e rollback. Nenhuma etapa requer migração do banco.
