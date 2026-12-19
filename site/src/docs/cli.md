---
titulo: CLI
descricao: Referência dos comandos dev, build e start e do executável do app, com todas as flags e padrões.
---

Esta página lista cada comando do Oxact, cada flag com o seu padrão e a variável de ambiente equivalente, quando existe.

## Comandos do projeto

Use a [instalação pelo clone](instalacao) para incluir `oxact` no PATH. Dentro do aplicativo, o template oferece estes scripts.

:::pm
npm run dev
npm run build
npm run build:binary
npm run start
:::

```bash
$ oxact --help
$ oxact --version
$ oxact build --help
```

## `dev`

Servidor de desenvolvimento com HMR. Sobe o Vite como processo filho (para transformar os módulos e cuidar do navegador) e faz o SSR no V8 do próprio Oxact.

```bash
$ oxact dev
$ oxact dev --port 4000 --app ./site
```

| Flag | Variável | Padrão | Para quê |
|---|---|---|---|
| `--app <pasta>` | — | `.` | Pasta da aplicação (onde ficam `package.json` e `vite.config.ts`). |
| `--port <porta>` | — | `3000` | Porta HTTP. |
| `--host <ip>` | — | `127.0.0.1` | Interface de rede. |
| `--vite-port <porta>` | — | uma porta livre | Porta interna do Vite. Livre por padrão, para rodar vários projetos ao mesmo tempo. |
| `--allow-net <hosts>` | `OXACT_ALLOW_NET` | nenhum host | Hosts que o `fetch` do servidor pode acessar, separados por vírgula. `*` libera todos. |
| `--secret <segredo>` | `OXACT_SECRET` | chave aleatória | Segredo das sessões (32+ caracteres). |
| `--database-url <url>` | `DATABASE_URL` | nenhum | `sqlite:arquivo.db`, `postgres://…` ou `mysql://…`. |
| `--client-entry <id>` | — | `/@oxact/entry-client` | Entry do cliente na raiz do Vite. Só para casos avançados. |
| `--server-entry <id>` | — | `/@oxact/entry-server` | Entry do servidor na raiz do Vite. Só para casos avançados. |

Em dev:

- `PORT` e `HOST` não são lidos; use `--port` e `--host`;
- há um isolate só, os cookies saem sem `Secure` e não há ISR nem cache de fragmento;
- o Vite roda com `OXACT_JS_RUNTIME`, senão `node`, senão `bun`;
- se o Vite encerrar, o `npm run dev` encerra junto;
- `/_oxact/mcp` é um servidor MCP para agentes, só de localhost (veja [Agentes e MCP](agentes)).

## `build`

Build de produção. Roda `vite build` (cliente) e `vite build --ssr` (servidor), gera o snapshot do V8 e pré-comprime os arquivos do cliente com brotli e gzip. O resultado fica em `dist/`.

```bash
$ oxact build
$ oxact build --binary dist/app
```

| Flag | Padrão | Para quê |
|---|---|---|
| `--app <pasta>` | `.` | Pasta da aplicação. |
| `--binary <arquivo>` | não gera | Grava também um executável com o app inteiro neste caminho (um arquivo, não uma pasta). |
| `--skip-vite` | desligado | Usa o `dist/` que já existe em vez de rodar o Vite. Refaz só o snapshot, a compressão e o executável. |
| `--native` | desligado | Experimental: empacota com o Rolldown embutido, sem Node. Exige um binário compilado com `--features native`. Não combina com `--skip-vite`. |
| `--analyze` | desligado | Tabela do peso de cada rota (JS, CSS, fontes, imagens) e `dist/analyze.html` com cada módulo. Veja [Só o necessário](so-o-necessario). |
| `--strict-budgets` | desligado | Rota acima do orçamento vira erro (`OXACT_STRICT_BUDGETS=1`). |
| `--static <pasta>` | não exporta | Exporta um site estático (como o `output: 'export'` do Next). Falha, com a lista, se alguma rota precisar de servidor. Não combina com `--binary`. Veja [Páginas estáticas](ssg#site-estatico-build-static). |

Além de `--strict-budgets`, o `build` lê `OXACT_AUTO_HYDRATE=0` (desliga a detecção de página sem JS); `OXACT_JS_RUNTIME` escolhe o runtime do Vite. Ao final, o build pré-renderiza as rotas estáticas ([SSG](ssg)) com `DATABASE_URL` e `OXACT_ALLOW_NET`, se definidos, e grava um resumo em `dist/build-report.json` (o MCP do dev o lê). O build também gera as variantes das imagens usadas com `<Image>` (veja [Imagens](imagens)). Ao terminar, mostra um resumo:

```text
build
  bundle de servidor      548.9 KB
  snapshot do V8         3939.4 KB  (130 ms)
  cliente                 236.9 KB → 69.3 KB em brotli (22 arquivos, 281 ms)
  executável               88.5 MB  dist/app
  pronto em 0.5 s
```

Esse é o exemplo `hello` do repositório com `--skip-vite`; os números variam com o app.

O que fica em `dist/`:

| Caminho | Conteúdo |
|---|---|
| `dist/client/` | Arquivos do navegador, com `.br` e `.gz` ao lado de cada um, e o manifest do Vite em `.vite/manifest.json` |
| `dist/server/entry.js` | Bundle de servidor, num arquivo só e minificado |
| `dist/server/snapshot.bin` | Snapshot do V8 com o bundle já avaliado |

## `start`

Serve um build de produção a partir da pasta `dist/`.

```bash
$ oxact start
$ PORT=8080 oxact start --dist build/dist
```

| Flag | Variável | Padrão | Para quê |
|---|---|---|---|
| `--dist <pasta>` | — | `dist` | Pasta gerada pelo `npm run build`. |
| `--port <porta>` | `PORT` | `3000` | Porta HTTP. |
| `--host <ip>` | `HOST` | `127.0.0.1` | Interface de rede. `0.0.0.0` em contêiner. |
| `--workers <n>` | `OXACT_WORKERS` | núcleos disponíveis | Quantidade de isolates V8. |
| `--allow-net <hosts>` | `OXACT_ALLOW_NET` | nenhum host | Hosts liberados para o `fetch` do servidor. |
| `--secret <segredo>` | `OXACT_SECRET` | chave aleatória | Segredo das sessões (32+ caracteres). |
| `--insecure-cookies` | — | desligado | Cookie de sessão sem `Secure`, só para HTTP sem TLS. |
| `--database-url <url>` | `DATABASE_URL` | nenhum | Banco. |
| `--http <modo>` | `OXACT_HTTP` | `auto` | `auto`, `isolates` ou `shared`. Veja [Configuração](configuracao). |
| `--trusted-proxies <cidrs>` | `OXACT_TRUSTED_PROXIES` | nenhum | Proxies cujo `X-Forwarded-For` vale para o IP do cliente. |
| `--rate-limit <máx/s>` | `OXACT_RATE_LIMIT` | desligado | Rate limit por IP em todas as rotas (ex.: `300/60`). |
| `--compression <on\|off>` | `OXACT_COMPRESSION` | `on` | Compressão do HTML renderizado. |
| `--compression-min-bytes <n>` | `OXACT_COMPRESSION_MIN_BYTES` | `1024` | Abaixo disso, resposta completa sai sem compressão. |
| `--csp <modo>` | `OXACT_CSP` | `strict` | `strict`, `report-only` ou `off`. Veja [Segurança](seguranca#content-security-policy-com-nonce). |
| `--csp-policy <política>` | `OXACT_CSP_POLICY` | política padrão | CSP própria; `{nonce}` vira o nonce. |
| `--frame-options <modo>` | `OXACT_FRAME_OPTIONS` | `sameorigin` | `sameorigin`, `deny` ou `off`. |
| `--hsts <segundos>` | `OXACT_HSTS` | desligado | Envia `Strict-Transport-Security`. |
| `--access-log <off\|json>` | `OXACT_ACCESS_LOG` | `off` | Log de acesso em JSON. Veja [Observabilidade](observabilidade#log-de-acesso). |
| `--cache-store <store>` | `OXACT_CACHE_STORE` | `memory` | `memory`, `redis` ou `disk`. Veja [Cache](cache#entre-replicas-e-restarts). |
| `--redis-url <url>` | `REDIS_URL` | nenhum | Redis do cache compartilhado. |
| `--cache-dir <pasta>` | `OXACT_CACHE_DIR` | nenhuma | Cache em disco: o ISR sobrevive ao restart. |
| `--cache-max-memory <bytes>` | `OXACT_CACHE_MAX_MEMORY` | 256 MiB | Limite do cache em memória. |
| `--previous-secrets <lista>` | `OXACT_PREVIOUS_SECRETS` | nenhum | Segredos antigos (vírgula): só verificam sessões. Veja [Sessão](sessao#trocar-o-segredo-sem-derrubar-ninguem). |
| `--session-max-age <s>` | `OXACT_SESSION_MAX_AGE` | 7 dias | Tempo de vida da sessão. |
| `--session-sliding` | `OXACT_SESSION_SLIDING` | desligado | Renova o cookie depois da metade da vida. |
| `--handoff` | `OXACT_HANDOFF` | desligado | Restart sem downtime: assume os sockets de quem está no ar. Veja [Deploy](deploy#restart-sem-downtime). |
| `--handoff-socket <caminho>` | `OXACT_HANDOFF_SOCKET` | `$TMPDIR/oxact-<porta>.sock` | Socket de controle do handoff. |
| `--cron <on\|off>` | `OXACT_CRON` | `on` | Tarefas de `app/cron/`. Veja [Cron](cron). |
| `--cron-lock <pasta>` | `OXACT_CRON_LOCK` | nenhum | Com várias réplicas, cada horário roda numa só. |

A flag vence a variável. Se `dist/server/snapshot.bin` existir, os isolates sobem dele.

## `migrate`

Migra um app Next.js (App Router). Por padrão só mostra o diff e o relatório; nada é gravado. Veja [Migrar do Next.js](migrar-do-next).


```bash
$ oxact migrate ../next-app --link "$PWD"
$ oxact migrate ../next-app --link "$PWD" --out ../pilot
```


| Flag | Para quê |
|---|---|
| `--link <clone>` | Usa dependências do clone com pnpm. |
| `--recipe <json>` | Aplica o contrato SSR revisado em cópia nova. Recusa `--write` e `--rsc`. |
| `--write` | Grava na própria pasta (e o relatório em `MIGRACAO.md`). |
| `--out <pasta>` | Copia o app para uma pasta nova e migra a cópia. |
| `--rsc` | Modo React Server Components: páginas `async` ficam como estão. |
| `--json` | Relatório em JSON (para CI). |
| `--no-diff` | Só o relatório. |

Sai com código 1 se houver bloqueios. O codemod é o pacote `@oxact/migrate` e roda no Node; no binário, `OXACT_MIGRATE` aponta para o script.

## Executável do app

O arquivo gerado por `npm run build -- --binary` é o servidor do app. Ele aceita as mesmas opções do `npm start`, menos `--dist` (o app está dentro do arquivo), e não tem subcomandos:

```bash
$ ./app --help
$ ./app --version
$ env HOST=0.0.0.0 OXACT_SECRET=... DATABASE_URL=sqlite:app.db ./app
$ ./app --port 8080 --workers 2 --insecure-cookies
```

## Outras variáveis

Valem para todos os comandos:

| Variável | Para quê |
|---|---|
| `RUST_LOG` | Nível dos logs (padrão `info`). Veja [Depurar e diagnosticar](depuracao). |
| `OXACT_V8_FLAGS` | Flags extras do V8, para diagnóstico. |
| `TOKIO_WORKER_THREADS` | Threads do runtime de I/O. |
| `OXACT_JS_RUNTIME` | Executável que roda o Vite (`dev` e `build`). |
| `OXACT_IMAGE_CACHE_DIR` | Pasta de cache em disco das imagens geradas em runtime pelo otimizador (`dev`, `start` e o executável). |
| `OXACT_BINARY` | Só no pacote npm: caminho de um binário Oxact para usar no lugar do pré-compilado (útil para testar um build local do framework). |

O wrapper do npm repassa `SIGINT`, `SIGTERM` e `SIGHUP` ao binário e sai com o mesmo código de saída. Plataformas sem binário pré-compilado recebem `Oxact: plataforma <sistema>-<arquitetura> ainda não tem binário pré-compilado.`

## Criar um app

Use o gerador do clone com `--local` ou `--link`. Veja [Instalação](instalacao).
