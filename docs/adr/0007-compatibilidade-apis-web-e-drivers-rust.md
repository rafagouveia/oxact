# ADR-0007: Compatibilidade — APIs Web padrão, sem APIs do Node, bancos por drivers Rust

- Status: Aceito
- Data: 2026-11-18

## Contexto

Quem cria uma aplicação quer usar o ecossistema: Postgres, ORMs, Tailwind,
bibliotecas de UI, SDKs (pagamento, e-mail, IA), autenticação. O runtime é um
V8 embutido sem Node (ADR-0001/0002), então nem todo pacote npm roda.

Hoje o mercado já tem um alvo comum para runtimes que não são Node: o conjunto
mínimo de APIs Web padronizado pelo **WinterTC** (Ecma TC55), que Cloudflare
Workers, Deno e Vercel Edge implementam. Bibliotecas que suportam esses runtimes
funcionam sem adaptação.

## Decisão

1. **Alvo de compatibilidade: APIs Web do WinterTC.** O isolate oferece `fetch`,
   `Request`/`Response`/`Headers`, `crypto.subtle`/`crypto.getRandomValues`,
   streams, `URL`, `TextEncoder`/`TextDecoder`, `AbortController`,
   `structuredClone` e timers. Implementações vêm das extensões `deno_*`
   (`deno_fetch`, `deno_crypto`), com a rede passando pela allowlist do Rust.
2. **Sem APIs do Node** (`node:fs`, `node:net`, `child_process`…). Isso reduz
   superfície de ataque e peso do runtime.
3. **Banco de dados por drivers Rust.** Conexão, pool e TLS ficam em Rust
   (`sqlx`: Postgres, SQLite, MySQL) e chegam ao JS como `ctx.db`. Os ORMs JS
   usam esse driver por adaptadores mantidos pelo framework:
   - Drizzle, pelos drivers *proxy* (`pg-proxy`, `sqlite-proxy`, `mysql-proxy`);
   - Kysely, por um dialect próprio;
   - Prisma, por driver adapter (a validar).
4. **Recursos que no Node exigiriam módulos nativos** (processamento de imagem,
   hash de senha, etc.) são oferecidos como ops Rust.

## Alternativas descartadas

- **Compatibilidade com Node (`deno_node` ou polyfills como `unenv`)** — roda mais
  pacotes, mas traz um runtime muito maior, mais superfície de ataque e
  comportamento divergente do Node real. Pode ser revista para um subconjunto
  pequeno se houver demanda concreta.
- **Drivers de banco em JS (`pg`, `postgres`, `mysql2`)** — exigem sockets TCP do
  Node; além disso, o pool em Rust é mais rápido e mantém credenciais fora do JS.

## Consequências

- Pacotes compatíveis com Cloudflare Workers tendem a funcionar sem mudança.
- Pacotes que dependem de Node não funcionam; a documentação precisa de uma
  lista de compatibilidade e das alternativas.
- O framework passa a manter adaptadores de ORM.
