# Server actions e segurança

```ts
// app/tarefas/actions.ts
"use server";
import { action, ActionError } from "@oxact/server/actions";
import { revalidateTag } from "@oxact/server/cache";
import { z } from "zod";

export const criarTarefa = action(
  {
    input: z.object({ titulo: z.string().trim().min(3).max(80) }),
    policy: "authenticated",                 // "public" | "authenticated" | { roles: ["admin"] }
    rateLimit: { max: 10, perSeconds: 60 },  // padrão: 60 por minuto por IP
  },
  async ({ titulo }, { session }) => {
    if (titulo === "proibido") throw new ActionError("título não permitido");
    revalidateTag("tarefas");
    return { titulo, autor: session.user };
  },
);
```

```tsx
import { criarTarefa } from "./actions";
await criarTarefa({ titulo });       // tipado; rejeita com ActionError
<form action={criarTarefa}>…</form>  // FormData também funciona
```

No cliente, o módulo vira um stub: o código da action e seus imports (banco,
segredos) nunca chegam ao navegador.

## O que o Rust faz antes do seu código

Nesta ordem, e o JS só roda se tudo passar:

1. `Content-Length` acima de 1 MiB (JSON) → 413 com `{ code: "payload_too_large" }`
   (o `ActionError` do cliente traz esse código)
2. CSRF: header `x-oxact-action` + mesma origem (`Sec-Fetch-Site`/`Origin`) → 403
3. Action existe → 404
4. Sessão: cookie `rr_session` assinado (HMAC-SHA256), `HttpOnly`, `SameSite=Lax`
5. Policy → 401/403
6. Rate limit por IP e action → 429 (atrás de proxy, veja abaixo)
7. Só agora o corpo é lido: até 1 MiB de JSON, ou o `upload` da action em
   multipart (tamanho, quantidade e tipo pelos magic bytes) → 413/422
8. JSON Schema gerado do Zod (`additionalProperties: false`; com arquivos, só
   os campos de texto) → 422 com `issues`

Até o passo 6 nenhum byte do corpo foi lido. Formulários sem JavaScript e
upload: [formulários e upload](formularios-e-upload.md).

## Rotas, route handlers e proxy

As mesmas peças protegem o resto do app, também antes do JS:

- `export const policy` num layout, `page.server.ts` ou `route.ts`: 401/403
  (ou redirect) no Rust, na carga, na navegação no cliente e na API
  ([rotas](rotas.md#quem-pode-ver-policy)).
- Route handlers: 405, limite de corpo, rate limit e CSRF opcional por rota
  ([route handlers](route-handlers.md)).
- Cookies definidos pelo app (route handlers e proxy) são montados pelo Rust:
  `HttpOnly` e `SameSite=Lax` por padrão, sem injeção de atributos, e o
  `rr_session` é recusado.
- O JS nunca vê o cookie de sessão: ele sai dos headers entregues a
  `headers()`/`cookies()`, e o proxy não consegue trocá-lo.

## Sessão

```ts
session.signIn("ana", { nome: "Ana", roles: ["admin"] });  // numa action
session.signOut();
```

```tsx
import { useSession } from "@oxact/client";
const session = useSession();   // { user, data } | null — atualiza sem reload
```

Os dados da sessão são assinados, não criptografados: o usuário pode lê-los.
Defina `OXACT_SECRET` (32+ caracteres) para as sessões sobreviverem a um
restart.

### Revogar

```ts
session.revoke();            // só esta sessão, no servidor: uma cópia do cookie também morre
session.revokeAll();         // todas as sessões do usuário atual, em todos os dispositivos
session.revokeAll("bia");    // todas as de outro usuário (ex.: um admin)
session.revokeAll(); session.signIn("ana");  // "sair dos outros dispositivos"
```

Fora das actions (route handler, cron), use `revokeAllSessions(usuário)` de
`@oxact/server/actions`.

Como funciona: cada login ganha um `sid` e a hora de emissão. A lista de
revogação guarda os `sid` revogados e, para cada usuário, um "revogado antes
de". Cada entrada vale só o tempo que a sessão revogada ainda viveria. Um
cookie revogado vale como "sem sessão" e é apagado na resposta seguinte, e
uma conexão WebSocket aberta com ele fecha com 1008.

Onde a lista fica depende do [cache compartilhado](cache-distribuido.md):

| Cache | Lista de revogação |
|---|---|
| Memória (padrão) | Só no processo; passa para a instância nova num `--handoff`, mas um restart comum a perde |
| Disco (`--cache-dir`) | Gravada no disco: sobrevive a restart nesta máquina |
| Redis (`REDIS_URL`) | Gravada no Redis e anunciada por pub/sub: vale na hora em todas as réplicas e sobrevive a restart |

A consulta continua em memória em todos os casos (o caminho quente não espera
o Redis): cada réplica mantém uma cópia, preenchida no boot a partir do cache.

### Trocar o segredo sem derrubar ninguém

O cookie leva o `kid` (identificador derivado da chave) que o assinou. Para
rotacionar:

```bash
OXACT_SECRET="<novo>" OXACT_PREVIOUS_SECRETS="<antigo>" oxact start
```

A chave nova assina e as antigas (até 8, separadas por vírgula) só verificam.
O cookie de uma chave antiga continua valendo e volta assinado pela nova na
próxima resposta. Quando a sessão mais longa já passou (`--session-max-age`),
tire o segredo antigo da lista: o que restou assinado por ele deixa de valer.

### Prazo e renovação

| Flag | Variável | Efeito |
|---|---|---|
| `--session-max-age <s>` | `OXACT_SESSION_MAX_AGE` | Tempo de vida da sessão; padrão 7 dias |
| `--session-sliding` | `OXACT_SESSION_SLIDING` | Passou da metade da vida, o cookie volta com o prazo inteiro (mesmo `sid`) |

Sem rotação, renovação nem revogações, o servidor não lê o cookie além do que
já lia.

## Senhas

```ts
import { hashPassword, verifyPassword } from "@oxact/server/actions";
```

Argon2id em Rust, fora do event loop.

## Rede e isolamento

- `fetch` no servidor só alcança hosts liberados: `OXACT_ALLOW_NET=api.stripe.com,api.openai.com`.
- O código da aplicação não vê APIs internas (`Deno`, sistema de arquivos, processos).
- Cada isolate tem limite de heap, de CPU síncrona e de tempo por renderização;
  um isolate interrompido é recriado.
- Headers de resposta definidos pelo JS passam por uma allowlist; cookies só pela
  sessão do Rust. Os headers de segurança abaixo são configurados no servidor,
  não pelo JS: a allowlist continua sem eles, de propósito (um `page.server.ts`
  não consegue desligar a CSP de uma rota). Se a resposta já trouxer um deles,
  o servidor não sobrescreve.

## IP do cliente atrás de um proxy

O rate limit conta por IP. Sem configuração, o IP é o do socket: atrás de um
proxy ou load balancer, **todos os usuários teriam a mesma cota**. Diga quais
proxies são confiáveis:

```
OXACT_TRUSTED_PROXIES=10.0.0.0/8,127.0.0.1 ./app
```

O `X-Forwarded-For` é lido da direita para a esquerda, até o primeiro IP que
não é de um proxy da lista: é o cliente. O que vem antes dele pode ter sido
forjado e é ignorado. Requisições que não chegam por um proxy da lista usam o
IP do socket. Não use `0.0.0.0/0`: qualquer cliente poderia escolher o próprio IP.

Para limitar todas as rotas (páginas, `/_oxact/data` e actions), não só as
actions: `--rate-limit 300/60` (300 por minuto por IP). Os arquivos estáticos
não contam. O limite de cada action continua valendo junto.

## Headers de segurança

Em toda resposta: `X-Content-Type-Options: nosniff`, `Referrer-Policy:
strict-origin-when-cross-origin` e `X-Frame-Options: SAMEORIGIN`
(`--frame-options deny|sameorigin|off`). HSTS só com `--hsts <segundos>`, e só
se o domínio inteiro tiver HTTPS: o navegador passa a recusar HTTP.

### Content-Security-Policy com nonce

Cada página sai com um nonce novo, gerado no Rust e passado ao React, que o põe
nos scripts que gera (bootstrap, hidratação, Suspense). A política padrão:

```
script-src 'self' 'nonce-…'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'
```

Ela bloqueia scripts inline injetados (o vetor comum de XSS) e scripts de outros
domínios. Estilos, imagens, fontes e `fetch` ficam livres. Para um script inline
próprio, use o nonce:

```tsx
import { useNonce } from "@oxact/client";
<script nonce={useNonce()} dangerouslySetInnerHTML={{ __html: "…" }} />
```

Script de terceiros (analytics) ou política mais fechada: `--csp-policy
"script-src 'self' 'nonce-{nonce}' https://plausible.io; img-src 'self' data:"`.
Para testar sem quebrar nada, `--csp report-only` só avisa no console. `--csp
off` desliga. No `oxact dev` a CSP fica desligada (o Vite injeta scripts).

Páginas ISR: o HTML guardado leva o nonce da renderização que o gerou, e a
resposta do cache repete a CSP com esse mesmo nonce até a página ser
regenerada. Esse nonce é visível a todos que recebem a página; a proteção contra
scripts injetados depois continua, mas é a mesma limitação do Next (onde o nonce
obriga a renderização dinâmica).

## Migrar uma ação privada

O [piloto SQLite](../../tests/fixtures/migrate-sqlite/actions.ts) usa login
público com limite explícito. Gravação e saída exigem sessão. Confira os
schemas e derive o proprietário da sessão verificada. O loader e a escrita
devem restringir o SQL pelo mesmo usuário. Uma policy de rota não substitui
a policy da ação. Não grave cookies, segredos ou campos privados no relatório.
O [guia de migração](migrar-do-next.md) descreve as condições da receita.
Valide com dois contextos de navegador, alternando as contas na mesma URL.
Confira o HTML inicial, a persistência após reiniciar, a saída e a ausência
de HIT compartilhado. Não publique o piloto como serviço de identidade.
