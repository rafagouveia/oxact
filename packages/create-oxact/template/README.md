# Meu app oxact

Com npm (troque pelo seu gerenciador: `pnpm`, `yarn` ou `bun run`):

```
npm install
npm run dev            # http://127.0.0.1:3000, HMR
npm run build:binary   # gera dist/app: um executável com tudo embutido
PORT=3000 OXACT_SECRET=... ./dist/app
```

O Vite roda com o Node 24+ ou com o Bun (o que estiver instalado).

- Rotas: pastas em `app/` (`page.tsx`, `layout.tsx`, `loading.tsx`,
  `error.tsx`, `not-found.tsx`, `[id]`, `[...slug]`).
- Dados: `page.server.ts` com `loader` (roda só no servidor).
- Mutações: arquivos `"use server"` com `action({ input: zod, policy })`.
- Banco: defina `DATABASE_URL` (`sqlite:app.db`, `postgres://…`, `mysql://…`) e
  use `db` de `@oxact/server/db` (ou Drizzle/Kysely).
- `fetch` no servidor: libere os hosts com `OXACT_ALLOW_NET=api.exemplo.com`.
