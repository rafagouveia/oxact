# ADR-0006: Framework reutilizável, opinativo no núcleo e extensível em camadas

- Status: Aceito
- Data: 2026-11-18

## Contexto

O projeto não é uma aplicação: é um **framework**, no papel que o Next.js ocupa,
usado para criar muitas aplicações. É preciso decidir quanto ele impõe
(convenções, estrutura) e quanto deixa livre, e como ele chega ao desenvolvedor.

Convenção demais engessa; convenção de menos faz cada app ser diferente, perde
as otimizações que o framework só consegue fazer quando conhece a estrutura e
abre brechas de segurança.

## Decisão

### Regra geral

O framework **impõe o que afeta performance e segurança** e **deixa livre o que é
gosto pessoal**.

| Imposto pelo framework | Livre para a aplicação |
|---|---|
| Roteamento por arquivos em `app/` (`page`, `layout`, `loading`, `error`, `not-found`) | Organização interna (`app/_components`, `src/`, etc.) |
| Actions via `"use server"` com schema e policy obrigatórios | Estilo (CSS, Tailwind, CSS Modules…) |
| Acesso a dados, cache, rede e segredos somente via `ctx` | Gerenciamento de estado no cliente |
| Camada de segurança em toda action, sem desligar | Bibliotecas de UI |
| Formato de build e de deploy (binário único) | Arquitetura de domínio (camadas, DDD, nada) |

### Distribuição em duas camadas

**Camada 1 — padrão, só TypeScript.**
O runtime é distribuído **pré-compilado** via npm, com pacotes por plataforma
(mesmo modelo de esbuild e Biome). A aplicação é só `package.json` + `app/`:

```
npm create oxact@latest meu-app
cd meu-app && npm run dev
```

O desenvolvedor da aplicação **não precisa ter Rust instalado** e já usa toda a
performance do runtime.

**Camada 2 — opcional, extensão nativa.**
Uma pasta `native/` com uma crate Rust da aplicação, para ops e actions nativas
(ver Q1) e middlewares próprios. Quando ela existe, o CLI compila um binário
próprio que liga as crates do framework à crate da aplicação. Só quem precisa
paga o custo de compilar Rust.

### Pontos de extensão (válvulas de escape)

Toda extensão passa por uma API pública e versionada, nunca por contornar o
núcleo:

- ops nativas e actions em Rust (camada 2);
- middlewares HTTP em Rust (camada 2);
- plugins do Vite (camada 1);
- configuração em `oxact.config.ts` (camada 1).

## Alternativas descartadas

- **Só biblioteca Rust (modelo axum)** — o usuário escreveria o `main.rs` e
  compilaria o V8 linkado em todo projeto; compilação lenta e exige Rust de todos.
- **Sem convenções** — impede otimizações de build (snapshot, manifest, divisão de
  código por rota) e deixa a segurança por conta de cada app.
- **Convenção total (estrutura de pastas fixa até no domínio)** — engessa sem
  ganho de performance ou segurança.

## Consequências

- Precisamos publicar e testar binários para cada plataforma alvo.
- As APIs públicas (convenções de `app/`, `ctx`, config e extensão nativa) passam a
  ter compatibilidade versionada; mudanças incompatíveis só em versão major.
- A camada 2 exige que as crates do framework sejam publicadas e estáveis como
  biblioteca, não só como binário.
