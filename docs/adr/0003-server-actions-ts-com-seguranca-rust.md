# ADR-0003: Server actions em TS com camada de segurança em Rust

- Status: Aceito
- Data: 2026-11-18

## Contexto

Queremos a semântica de server actions do React/Next (`"use server"`,
`<form action>`, `useActionState`), atualização instantânea ao editar código de
servidor e o Rust garantindo a segurança.

## Decisão

1. A lógica de servidor (actions e loaders) é escrita em **TypeScript**, com
   `"use server"`, e executa no V8 embutido.
2. Toda requisição de action passa **primeiro** pela camada de segurança em Rust,
   que aplica, nesta ordem: limite de payload → sessão → CSRF → policy de
   autorização → rate limit → validação de schema. Só então o JS é chamado.
3. O schema de cada action é declarado em TS (Zod 4), convertido para JSON Schema
   no build e validado em Rust — payload inválido nunca chega ao JS.
4. A action recebe um `ctx` com apenas as capacidades expostas pelo Rust
   (`ctx.db`, `ctx.cache`, `ctx.fetch`, `ctx.session`). Segredos ficam no Rust e
   são usados por handle, nunca entregues como valor ao JS.
5. Autorização é obrigatória por padrão: action sem policy declarada não sobe.

Fluxo de transporte: o plugin do Vite troca cada action, no bundle do cliente,
por um stub que faz `POST /_action/<id>`; o build gera um manifest
(id, schema, policy) que o Rust carrega na inicialização.

## Alternativas descartadas

- **Actions apenas em Rust** — tipagem forte e performance, mas cada edição exige
  compilar Rust, o que contraria o refresh instantâneo.

Actions nativas em Rust como complemento opcional estão em aberto
(ver OPEN-QUESTIONS).

## Consequências

- Editar uma action não recompila Rust.
- A camada de segurança é uma única implementação, auditável e testável com fuzzing.
- Bibliotecas npm de acesso a dados que dependem de Node não servem; o acesso a
  dados é pela API do `ctx`.
