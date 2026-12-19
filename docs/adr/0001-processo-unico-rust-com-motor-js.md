# ADR-0001: Processo único — Rust como host com motor JS embutido

- Status: Aceito
- Data: 2026-11-18

## Contexto

No dotReact, ASP.NET Core é a borda HTTP e o React SSR roda num sidecar Node,
com protocolo versionado, IPC, supervisão de processo e health checks. Funciona,
mas são duas camadas: dois runtimes, dois deploys lógicos, latência de IPC e
muito código de orquestração.

O objetivo aqui é que servidor e React "façam parte um do outro", como no Node,
Deno ou Bun — mas com o host em Rust.

## Decisão

Um único processo Rust que:

- é a única borda HTTP;
- embute o motor JavaScript e executa nele o SSR do React e o código `"use server"`;
- expõe ao JS apenas as capacidades que decidir expor (dados, cache, fetch,
  segredos), funcionando como camada de segurança.

Não existe sidecar, nem processo Node em produção.

## Alternativas descartadas

- **Sidecar Node (modelo dotReact)** — mantém duas camadas, IPC e supervisão.
- **Sidecar Bun** — mesmo problema; o Bun não é embutível como biblioteca.
- **Backend 100% Rust com React só no cliente** — perde SSR e a semântica de
  server actions do React.

## Consequências

- Deploy como binário único; chamadas JS → Rust sem rede nem serialização de IPC.
- O motor JS não oferece APIs do Node: bibliotecas npm que dependem de `node:*`
  não funcionam sem polyfill.
- Concorrência, limites de memória e timeouts do motor passam a ser
  responsabilidade do framework.
