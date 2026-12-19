---
titulo: Agentes (MCP)
descricao: O servidor MCP do npm run dev para Claude Code, Cursor e outros agentes, e o AGENTS.md com as convenções do framework.
---

Nesta página você vai ligar um agente de código ao `npm run dev`, para ele consultar as rotas, os erros com stack, os logs e o cache em vez de adivinhar.

## O endpoint

Com `npm run dev` rodando, `http://localhost:3000/_oxact/mcp` é um servidor [MCP](https://modelcontextprotocol.io) no transporte Streamable HTTP. O terminal avisa na partida:

```text
INFO MCP para agentes em http://127.0.0.1:3000/_oxact/mcp (só localhost)
```

- Só existe em `npm run dev`. Em produção, a URL responde 404.
- Só responde ao próprio computador: o IP da conexão precisa ser de loopback, e os headers `Host` e `Origin` também (uma página de outro site não consegue chamá-lo, nem por DNS rebinding).
- Respostas em `application/json`, sem stream do servidor (`GET` responde 405).

## Ferramentas

| Ferramenta | O que devolve |
|---|---|
| `list_routes` | As rotas de `app/`: caminho, tipo (página, route handler, arquivo de metadata), arquivos, policies, `cache` (ISR e SSG), loader, `generateStaticParams`, `dynamicParams`, hidratação |
| `get_errors` | Os últimos erros: os do SSR, com a stack passada pelos source maps do Vite (`app/quebra/page.tsx:2:9`), e os do navegador |
| `get_logs` | As últimas linhas do terminal (Rust), do `console` do servidor e do `console` do navegador. Filtros: `source`, `level`, `contains`, `limit` |
| `get_cache_stats` | Entradas e bytes do cache compartilhado. Em dev o ISR e o `<Cached>` ficam desligados |
| `get_render_times` | Para cada caminho servido: quantidade, média, máximo, último status e estado do cache (tempo até os headers) |
| `get_config` | O `oxact.config.ts` avaliado (o JSON que o Rust aplica) e as opções HTTP |
| `get_build_report` | O último `npm run build`: tamanhos, tempos, páginas pré-renderizadas e o peso de cada rota |

O console do navegador chega ao servidor por um script que o plugin do Vite acrescenta só em dev: `console.error`, `console.warn`, erros não tratados e promises rejeitadas.

## Claude Code

Um app criado com `create-oxact` já traz um `.mcp.json`, e o Claude Code pede para aprovar o servidor na primeira vez. Para registrar à mão:

```bash
$ claude mcp add --transport http oxact "http://localhost:3000/_oxact/mcp"
```

## Cursor

Em `.cursor/mcp.json`, na raiz do projeto:

```json .cursor/mcp.json
{
  "mcpServers": {
    "oxact": { "url": "http://localhost:3000/_oxact/mcp" }
  }
}
```

## Outros clientes

- **VS Code** (Copilot): `.vscode/mcp.json` com `{ "servers": { "oxact": { "type": "http", "url": "http://localhost:3000/_oxact/mcp" } } }`.
- **Qualquer cliente com Streamable HTTP**: a URL acima, sem autenticação.
- **Clientes só com stdio**: use uma ponte como o `mcp-remote` (`npx mcp-remote "http://localhost:3000/_oxact/mcp"`).

Troque a porta se o dev usa `--port`.

## AGENTS.md

O `create-oxact` gera um `AGENTS.md` com as convenções do framework: rotas por arquivos, `page.server.ts`, actions com policy obrigatória, formulários, upload, sessão, cache, rotas tipadas e o que não existe no servidor (APIs do Node). Agentes que leem `AGENTS.md` (Claude Code, Cursor, Codex e outros) seguem essas regras sem precisar descobri-las no código.
