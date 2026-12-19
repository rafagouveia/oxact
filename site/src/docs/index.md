---
titulo: Primeiros passos
descricao: Crie uma aplicação React, migre uma rota do Next.js ou meça o que chega ao navegador.
---

Escreva páginas em React e TypeScript. Um executável Rust usa o V8 para renderizá-las e cuida de HTTP, sessão e cache. Você precisa do Rust para compilar a CLI a partir do clone. O executável de produção pode rodar sem Node.

## Escolha seu caminho

:::cartoes
- [Criar uma aplicação](instalacao) Prepare a CLI local e abra a primeira página.
- [Migrar do Next.js](migrar-do-next) Veja o diff antes de gerar uma cópia do App Router.
- [Seguir o tutorial](tutorial) Leia e grave tarefas com SQLite.
- [Medir a entrega](benchmarks) Compare latência, memória e JS em cenários separados.
:::

## Da rota ao navegador

| Arquivo | Responsabilidade |
|---|---|
| `app/page.tsx` | Renderiza a página em React. |
| `app/page.server.ts` | Carrega dados no servidor e define cache quando apropriado. |
| `app/actions.ts` | Declara mutações com `"use server"`, validação e política de acesso. |

O SSR é o padrão. Uma página de leitura pode sair sem JavaScript de hidratação. Para usar [Server Components](rsc), escolha `rsc: true` no app inteiro. Meça os dois modos na sua rota com o [relatório do build](so-o-necessario).

<div data-widget="ciclo"></div>

## Antes de colocar no ar

- Verifique [bibliotecas](compatibilidade) que precisam de Node. No servidor, use o [banco do framework](dados) no lugar de drivers JS como `pg`.
- Defina a [política de acesso](seguranca) de cada action. Teste duas contas e confira o HTML após o logout. Mantenha dados pessoais fora do [cache compartilhado](cache).
- Teste teclado e foco no navegador. Depois, gere o [executável](deploy) e confira os limites de memória com carga representativa.
