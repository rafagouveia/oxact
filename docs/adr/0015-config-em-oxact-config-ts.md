# ADR-0015: Config do app em `oxact.config.ts`, aplicada em Rust como JSON

- Status: Aceito
- Data: 2026-11-21
- Fecha: Q11

## Contexto

O ARCHITECTURE.md e o ADR-0006 prometiam um `oxact.config.ts`, mas só
havia flags e variáveis de ambiente. Para migrar um app Next faltavam
`redirects`, `rewrites` e `headers`, e as fases seguintes precisam de um lugar
para `trustedProxies`, CSP, compressão (Fase 10) e `images` (Fase 12). A Q11
pesava TS contra TOML.

Duas restrições: o caminho quente não pode rodar JS para aplicar uma regra, e
o executável único tem que levar a config com ele.

## Decisão

1. **TypeScript, como no Vite e no Next.** `oxact.config.ts` (ou `.mts`,
   `.js`, `.mjs`) na raiz, com `defineConfig` de `@oxact/vite`. Os campos
   podem ser funções assíncronas (`async redirects()`), como no Next.
2. **Avaliado no Node pelo plugin do Vite**, com o `runnerImport` do Vite, no
   build e no dev. O resultado é validado e vira JSON:
   `dist/server/oxact.json`. O `oxact build --binary` o guarda no
   payload do executável (campo novo e opcional no cabeçalho).
3. **O Rust aplica as regras sem JS.** `crates/server/src/config.rs` compila os
   padrões no estilo do Next (`:nome`, `:nome?`, `:nome*`, `:nome+`,
   `:nome(regex)`, `(.*)`) para `regex`, com `has`/`missing`. A ordem por
   requisição é a do Next, com uma diferença: o proxy roda depois dos arquivos
   estáticos.
4. **No dev**, o plugin serve o mesmo JSON em `/__oxact/config` e o avalia
   de novo quando o arquivo (ou algo que ele importa) muda; o Rust consulta a
   cada requisição.
5. **As opções do servidor ficam numa seção `server`**, espelho do
   `HttpOptions` da Fase 10. `AppConfig::apply_server_options()` a aplica: flag
   ou variável de ambiente vence a config, que vence o padrão. A CLI marca o
   que veio de fato do usuário (`ExplicitHttp`, pelo `value_source` do clap),
   para o valor padrão de uma flag não apagar a config. Os `trustedProxies` se
   somam aos da flag.
6. **O build nativo (`--native`) falha se houver config**, em vez de ignorá-la.

## Alternativas descartadas

- **TOML ou JSON escrito à mão** — sem tipos nem funções, e a migração do
  `next.config.js` fica mais longa.
- **Avaliar a config no V8 a cada requisição** — custo no caminho quente e um
  ambiente diferente do build (sem `process.env`).
- **Ler a config pelo bundle de servidor (um invoke na partida)** — funciona,
  mas esconde o resultado dentro do JS; o JSON no `dist` dá para inspecionar e
  versionar.

## Consequências

- Um app sem config, sem proxy, sem route handlers e sem policies não muda de
  caminho: as regras só ligam quando existem (`Edge::active`).
- Com `redirects`, `rewrites` ou `app/proxy.ts`, a navegação no cliente
  pergunta ao servidor (`/_oxact/data`) antes de cada troca de rota, para
  valer a mesma regra.
- `rewrites` só aceitam destinos internos; proxy reverso para fora fica para
  depois.
- O build nativo precisa avaliar TS para suportar a config (Q12).
