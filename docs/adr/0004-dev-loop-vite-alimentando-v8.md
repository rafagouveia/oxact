# ADR-0004: Dev loop — Vite (Rolldown) alimentando o V8 embutido

- Status: Aceito
- Data: 2026-11-18

## Contexto

Premissa do projeto: atualização instantânea, sem reload de página e sem esperar
servidor reiniciar. Também queremos que o código rode no **mesmo motor** em dev e
em produção, para evitar diferenças de comportamento.

## Decisão

- **Vite com Rolldown** transforma os módulos; `@vitejs/plugin-react` dá o
  React Fast Refresh no navegador.
- O SSR e as actions em dev rodam no **V8 do binário Rust**, não no Node: um
  ModuleRunner da Environment API do Vite envia os módulos transformados ao
  runtime Rust.
- Ao editar código de servidor, o runtime invalida e reimporta só o módulo
  alterado no isolate; o navegador recebe um aviso pelo WebSocket e rebusca as
  props da rota atual **sem full reload**, preservando o estado do React.
- Rust só recompila quando muda o próprio framework ou uma op nativa.

## Alternativas descartadas

- **SSR em Node no dev e V8 em produção** — dois motores, risco de divergência.
- **Pipeline próprio com Oxc dentro do binário** — elimina Node até no dev, mas
  perde o ecossistema de plugins do Vite. Adiado: só se as medições
  mostrarem que o Vite é gargalo.

## Consequências

- Em dev ainda existe um processo Node (o Vite), só como transformador de
  módulos; produção não tem Node.
- A integração com a Environment API é a peça mais nova e precisa ser validada
  na prova de conceito.

## Nota de implementação (2026-11-18)

Implementado com um `ModuleRunner` do Vite rodando dentro do isolate, com
transporte `invoke` por uma op Rust que faz `POST /__oxact/invoke` no
plugin. A cada SSR o isolate pergunta quais arquivos mudaram e invalida só
esses módulos e seus importadores. Medido: edição → tela em 22 ms (mediana),
SSR após a edição com TTFB de 7 ms.

Alternativas ao Vite avaliadas e mantidas descartadas:

- **Rsbuild/Rspack** — bundler em Rust, rápido, mas empacota em dev; o HMR já
  está em ~22 ms com o Vite e o Rspack não tem equivalente à Environment API
  para rodar o SSR no nosso V8.
- **Turbopack** — atrelado ao Next.js, não é usável como ferramenta separada.
- **Farm** — compatível com plugins do Vite, porém ecossistema bem menor.

O Vite 8 já usa Rolldown e Oxc (Rust) por baixo. A troca por um pipeline
próprio com Oxc dentro do binário continua adiada até uma medição mostrar o
Vite como gargalo.
