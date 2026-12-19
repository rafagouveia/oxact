# ADR-0010: Build de produção sem Node (Rolldown embutido)

- Status: Proposto (experimental, atrás da feature `native`)
- Data: 2026-11-19

## Contexto

Em produção o oxact já não precisa de Node (executável único). O build ainda
precisa: `oxact build` chama `vite build` duas vezes. O Vite 8 empacota com o
Rolldown, que é Rust e é publicado como crate (`rolldown`), assim como o Oxc
(parser e transformações de TS/JSX).

## Decisão (proposta)

`oxact build --native` empacota cliente e servidor com o Rolldown dentro do
próprio binário (`crates/native-build`). O que o plugin do Vite faz no build foi
portado para um plugin Rust: módulos virtuais, varredura de rotas, `"use server"`
(com o parser do Oxc), CSS puro e os shims do React (ADR-0011; os mesmos arquivos
em `packages/vite/shims`). A saída é o mesmo `dist/`, e snapshot e pré-compressão
seguem iguais.

## Consequências

- Build do exemplo `hello` em 0,5 s (Vite: ~1 s), sem Node instalado; passa em
  todos os testes de navegador (hidratação, rotas, actions, sessão, CSS,
  fragmentos) nos dois modos de HTTP.
- Binário ~11 MB maior. Por isso, por ora, só com `--features native`.
- O Rolldown liga o `arbitrary_precision` do `serde_json` para o binário todo
  (unificação de features do Cargo). Números convertidos pelo `serde_v8` viravam
  objetos no JS; por isso JSON cruza a fronteira do V8 como texto (teste
  `json_inputs_keep_numbers`).
- Ainda depende do Vite: o **dev** (HMR) e CSS com PostCSS/Tailwind. Instalar
  dependências ainda exige um gerenciador de pacotes (npm, pnpm ou bun).
- Duas implementações do build (Vite e nativa) até uma substituir a outra:
  a lógica de rotas e de `"use server"` existe em TS e em Rust.

## Para aceitar

- Dev server sem Node (HMR com Rolldown) ou decisão de manter o Vite no dev.
- CSS com Tailwind v4 (o compilador tem núcleo em Rust) ou PostCSS.
- Teste de paridade entre o build do Vite e o nativo no CI.
