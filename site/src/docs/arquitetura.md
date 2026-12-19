---
titulo: Por dentro
descricao: Um processo Rust com isolates V8, snapshot, HTTP na thread do isolate e o que fica em cada lado.
---

Esta página explica o caminho de uma requisição dentro do Oxact e por que ele é rápido. Não é preciso saber disso para escrever um app, mas ajuda a decidir onde gastar tempo e a ler os números do [guia de desempenho](desempenho).

## Um processo, vários isolates

O servidor é um binário Rust só. Ele embute o V8 (via `deno_core`) e cria um **isolate por thread**: cada isolate tem seu próprio heap, seu event loop e uma cópia do app. Por padrão, há um isolate por núcleo disponível (`OXACT_WORKERS` muda isso).

```text
┌─────────────────────── 1 processo (binário Rust) ───────────────────────┐
│                                                                         │
│   thread 1                  thread 2                  thread N          │
│   ┌───────────────────┐     ┌───────────────────┐                       │
│   │ HTTP (hyper)      │     │ HTTP (hyper)      │        …              │
│   │  ├─ estático      │     │  ├─ estático      │                       │
│   │  ├─ ISR HIT       │     │  ├─ ISR HIT       │   (saem do Rust,      │
│   │  └─ SSR           │     │  └─ SSR           │    sem tocar no V8)   │
│   │      ▼            │     │      ▼            │                       │
│   │  isolate V8       │     │  isolate V8       │                       │
│   │  React · loader   │     │  React · loader   │                       │
│   │  · action         │     │  · action         │                       │
│   └─────────┬─────────┘     └─────────┬─────────┘                       │
│             │ ops                     │ ops                             │
│             ▼                         ▼                                 │
│   ┌─────────────────── compartilhado (Rust) ─────────────────────────┐  │
│   │ cache (moka) · pool do banco (sqlx) · fetch com allowlist        │  │
│   │ Argon2 · sessão · CSRF · rate limit · JSON Schema                │  │
│   └──────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

Cada requisição vai para o isolate da thread que a recebeu. Se ele tiver mais de 2 renderizações a mais que o isolate menos ocupado, ela segue para outro.

## HTTP na thread do isolate

No Linux, cada thread de isolate abre o próprio socket com `SO_REUSEPORT`, e o kernel divide as conexões entre elas. A requisição é lida, renderizada e respondida na mesma thread, sem troca de contexto. Num núcleo, o mesmo render feito a partir de outra thread levava 47 µs em vez de 24 µs (ADR-0012).

- GET e HEAD de páginas e arquivos vão direto do hyper para o SSR ou para os arquivos em memória.
- Actions e `/_oxact/data` passam pelo roteador do axum.
- Uma página sem Suspense pendente sai num corpo só, com `Content-Length`. As outras saem em streaming.
- Os headers da requisição têm 30 s para chegar.

`--http shared` (ou `OXACT_HTTP=shared`) volta ao servidor HTTP separado. Fora do Linux, com mais de um isolate, esse é o modo usado. Não há HTTP/2 em texto puro: em produção, o TLS e o HTTP/2 ficam no proxy.

## Snapshot: subida em milissegundos

No `npm run build`, um subprocesso avalia o bundle do servidor (React e o app inteiro) e grava o estado do V8 em `dist/server/snapshot.bin`. Em produção, cada isolate nasce desse snapshot em vez de interpretar o JavaScript de novo.

- Subir 4 isolates a partir do snapshot leva 12 ms (README).
- Da execução à primeira resposta: 72 a 90 ms no benchmark; o Next.js levou 477 a 655 ms.

É por isso que o código no nível do módulo não pode acessar banco, cache nem rede: ele roda no build, onde nada disso existe. Objetos `Intl` criados nesse momento ficam preguiçosos e só nascem no primeiro uso. Sem `snapshot.bin`, o servidor avalia o bundle na subida.

## SSR com a build de strings do React

O Oxact usa `renderToPipeableStream` de `react-dom/server.bun`, a build oficial do React que escreve strings em vez de bytes. A cada `flush`, o texto vai ao Rust numa chamada só, já em UTF-8 (ADR-0011).

O que isso tira do caminho:

- a conversão de cada tag para `Uint8Array` em JS, que era cerca de 26% do tempo de JS na página leve;
- os timers de 0 ms, que faziam cada rodada do React esperar o próximo milissegundo;
- uma promise por requisição para detectar desconexão: o Rust confere a cada 50 ms se o cliente foi embora e aborta o render.

O build aplica duas trocas pequenas no arquivo do React e falha se ele passar a usar outra API do Node.

## O que fica em Rust e o que fica em JS

| Rust | JavaScript (no V8) |
|---|---|
| HTTP e compressão (brotli/gzip) | Renderização React (SSR) |
| Arquivos estáticos em memória, já comprimidos | Roteador, layouts, `notFound`/`redirect` |
| ISR: guarda, serve e regenera páginas | Loaders (`page.server.ts`) |
| CSRF, sessão assinada, policy, rate limit, JSON Schema | Código das actions e o Zod (transformações, refinamentos) |
| Hash de senha (Argon2id) | Componentes e hooks da aplicação |
| Pool do banco (Postgres, SQLite, MySQL), com TLS e credenciais | Drizzle e Kysely, que só montam SQL |
| Cache compartilhado (moka), `fetch` com allowlist | |
| Watchdog de CPU e memória | |

O JS só alcança o que o Rust expõe. O código da aplicação não vê `Deno`, sistema de arquivos nem processos. Os headers que o JS define passam por uma allowlist (`cache-control`, `content-language`, `link`, `location`, `vary`, `x-robots-tag`), e cookies só saem pela sessão.

## Limites por isolate

| Limite | Padrão | O que acontece |
|---|---|---|
| Heap do V8 | 512 MiB | Perto do limite, o JS é interrompido. |
| JS síncrono sem devolver o controle | 5 s | O watchdog interrompe o JS (um laço infinito, por exemplo). |
| Tempo de uma renderização, do início ao último byte | 30 s | A renderização é abortada. |
| Renderizações simultâneas por isolate | 64 | As seguintes esperam. |

Quando um isolate é interrompido por CPU ou memória, as renderizações em andamento nele falham com 500, e ele é recriado na mesma thread a partir do snapshot. As outras threads seguem atendendo. Esses valores são fixos por enquanto.

Como o HTTP roda na thread do isolate, um JS síncrono longo também atrasa o aceite de conexões daquela thread até o watchdog agir. Mantenha o render curto (veja o [guia de desempenho](desempenho)).

## Dev e produção

| | `npm run dev` | Produção (`npm run build` + `start` ou binário) |
|---|---|---|
| Código do servidor | Módulos vêm do Vite, um a um, por um `ModuleRunner` dentro do isolate | Bundle minificado, restaurado do snapshot |
| Mudou um arquivo | Só o módulo alterado e quem o importa são reavaliados; Fast Refresh no navegador | Novo build |
| ISR | Desligado: toda página é renderizada | Ligado (`x-oxact-cache`) |
| `<Cached>` | Renderiza sempre, sem guardar | Guarda o HTML no cache |
| `hydrate = false` | Ignorado (o HMR continua funcionando) | A página sai sem JS |
| Manifest das actions | Lido a cada chamada | Lido uma vez na subida |
| Cookie de sessão | Sem `Secure` | Com `Secure` (desligue com `--insecure-cookies`) |
| Arquivos do cliente | Servidos pelo Vite | Em memória, pré-comprimidos |

Teste o desempenho sempre num build de produção: em dev, o cache e o snapshot estão desligados de propósito.
