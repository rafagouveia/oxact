# Agentes e MCP

`oxact dev` expõe `http://localhost:3000/_oxact/mcp`: MCP no
transporte Streamable HTTP (JSON-RPC, respostas em JSON). Só em dev e só de
localhost (IP de loopback e `Host`/`Origin` locais, contra DNS rebinding).

| Ferramenta | O que devolve |
|---|---|
| `list_routes` | rotas com tipo, arquivos, policies, cache (ISR/SSG), loader e hidratação |
| `get_errors` | erros de SSR com a stack pelos source maps do Vite, e os do navegador |
| `get_logs` | terminal (Rust), `console` do V8 e do navegador |
| `get_cache_stats` | entradas e bytes do cache compartilhado |
| `get_render_times` | tempo até os headers por caminho |
| `get_config` | `oxact.config` avaliado e opções HTTP |
| `get_build_report` | `dist/build-report.json`, páginas pré-renderizadas e peso por rota |

## Conectar

- **Claude Code**: `claude mcp add --transport http oxact http://localhost:3000/_oxact/mcp`
  (o `create-oxact` já gera um `.mcp.json`).
- **Cursor**: `.cursor/mcp.json` com
  `{ "mcpServers": { "oxact": { "url": "http://localhost:3000/_oxact/mcp" } } }`.
- **VS Code**: `.vscode/mcp.json` com
  `{ "servers": { "oxact": { "type": "http", "url": "http://localhost:3000/_oxact/mcp" } } }`.
- Clientes só com stdio: `npx mcp-remote http://localhost:3000/_oxact/mcp`.

## AGENTS.md

O `create-oxact` gera `AGENTS.md` com as convenções do framework (rotas,
`page.server.ts`, actions com policy, formulários, upload, sessão, cache,
rotas tipadas, sem APIs do Node).

Implementação: `crates/server/src/mcp.rs` e `devtools.rs`;
`packages/vite/src/devtools.ts`. Teste: `tests/smoke/mcp.mjs`.

## Revisar migrações no CI

Use a [prévia de migração](migrar-do-next.md) com `--json` em fontes confiáveis.
Confira primeiro o código de saída. Com 2, leia stderr, pois a CLI pode
encerrar sem produzir JSON. Com 1, inspecione os bloqueios. Com 0, revise
também entradas `manual` e `change`. Uma saída bem-sucedida pode exigir
intervenção humana. Registre apenas caminhos, tipo e instrução da revisão.
Em prévia, exija `write === false`. Não atualize hashes por conta própria.
O [manifesto de assets](so-o-necessario.md) descreve o orçamento potencial.
Valide em navegador as operações e os bytes de cada rota.
