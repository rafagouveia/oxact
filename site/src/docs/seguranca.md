---
titulo: Segurança
descricao: O que o framework garante sem você escrever código e o que conferir antes de ir para produção.
---

Esta página separa duas coisas: o que o Oxact já faz por você (em Rust, antes do seu JavaScript rodar) e o que continua sendo responsabilidade do app. No fim há um checklist de produção.

## O que o framework garante

### Verificações antes da action

Cada chamada a uma server action passa por estas verificações em Rust. O código da action só roda se todas passarem:

| Ordem | Verificação | Se falhar |
|---|---|---|
| 1 | Corpo de até 1 MiB | `413`, código `payload_too_large` |
| 2 | CSRF: header `x-oxact-action: 1` e mesma origem (`Sec-Fetch-Site: same-origin` ou, sem ele, `Origin` igual ao `Host`) | `403`, código `csrf` |
| 3 | `Content-Type: application/json` | `415`, código `bad_request` |
| 4 | A action existe | `404`, código `not_found` |
| 5 | Sessão e policy da action | `401` `unauthenticated` ou `403` `forbidden` |
| 6 | Rate limit por IP e por action (atrás de proxy, veja [IP do cliente](#ip-do-cliente-atras-de-um-proxy)) | `429`, código `rate_limited` |
| 7 | Corpo é JSON com `input` | `400`, código `bad_request` |
| 8 | `input` contra o JSON Schema gerado do seu schema Zod | `422`, código `validation`, com `issues` |

O JSON Schema é gerado com `additionalProperties: false`: campos que o schema não declara são recusados. Depois disso o seu schema ainda roda no JS, para aplicar transformações e valores padrão.

Toda action declara uma `policy`. Não existe action sem policy: `action()` lança `toda action precisa declarar uma policy`.

```ts app/admin/actions.ts
"use server";
import { action } from "@oxact/server/actions";
import { z } from "zod";

export const apagarUsuario = action(
  {
    input: z.object({ id: z.number().int().positive() }),
    policy: { roles: ["admin"] },
    rateLimit: { max: 5, perSeconds: 60 },
  },
  async ({ id }) => {
    // só chega aqui quem tem "admin" em session.data.roles
  },
);
```

Veja o caminho completo de uma chamada em [Server actions](actions).

### Sessão assinada

- O cookie `rr_session` é assinado com HMAC-SHA256 usando uma chave derivada de `OXACT_SECRET`. Um cookie alterado vale como "sem sessão".
- Sai com `HttpOnly` (o JS da página não lê), `SameSite=Lax`, `Path=/` e, em produção, `Secure`.
- Expira em 7 dias.
- Só o Rust escreve o cookie, quando uma action chama `session.signIn()` ou `session.signOut()`.
- Páginas renderizadas para quem tem sessão saem com `Cache-Control: private, no-cache` e nunca entram no cache de páginas (ISR).

:::aviso Assinado, não criptografado
O usuário consegue ler o conteúdo da sessão (é base64). Ele não consegue alterá-lo. Não guarde segredos, tokens de API nem dados sensíveis em `session.data`.
:::

### Senhas

`hashPassword` e `verifyPassword` (de `@oxact/server/actions`) usam Argon2id em Rust, fora do event loop do isolate. A comparação é em tempo constante.

```ts
import { hashPassword, verifyPassword } from "@oxact/server/actions";

const hash = await hashPassword(senha);
const ok = await verifyPassword(senha, hash);
```

### Rede do servidor por allowlist

O `fetch` no servidor só alcança os hosts de `OXACT_ALLOW_NET`. Por padrão a lista é vazia: nenhum `fetch` sai. Isso limita o que uma dependência comprometida ou uma URL vinda do usuário consegue acessar (por exemplo, a rede interna da nuvem).

### Isolamento do JavaScript

- O código do servidor roda num V8 sem APIs do Node: sem `fs`, `net`, `child_process`, `process` nem `require`. As APIs internas do Deno também ficam escondidas.
- O que o JS alcança fora do V8 passa por operações do Rust: banco (`db`), cache, `fetch` com allowlist, Web Crypto e senhas.
- Cada isolate tem limite de memória (512 MiB), de JS síncrono (5 s) e de tempo por renderização (30 s). Um isolate que passa do limite é interrompido e recriado; o processo continua no ar.
- Um módulo `"use server"` vira um stub no navegador: o código da action e o que ele importa (banco, chaves) nunca vão para o bundle do cliente. O mesmo vale para `page.server.ts`.

### Policy das rotas no Rust

`export const policy` num layout, `page.server.ts` ou `route.ts` é checada no
Rust antes de qualquer JS da rota: `401` sem sessão (ou um redirect), `403` sem
o papel. Vale na carga, na navegação no cliente e nos route handlers. Veja
[rotas](rotas#quem-pode-ver-policy).

### Route handlers

Antes do `route.ts` rodar, o Rust confere o método (`405`), o tamanho do corpo
(1 MiB por padrão, `413`), o rate limit por IP (`429`) e, com
`export const csrf = true`, a mesma origem (`403`). Veja
[route handlers](route-handlers#o-que-o-rust-checa-antes).

### Headers por allowlist

Uma página só consegue definir estes headers de resposta: `cache-control`, `content-language`, `link`, `location`, `vary` e `x-robots-tag`. Valores com quebra de linha são recusados. Route handlers e o proxy escolhem os headers da resposta, menos os do transporte (`content-length`, `transfer-encoding`, `connection`...). Os headers de segurança não estão na lista, de propósito: eles são configurados no servidor, e um `page.server.ts` não consegue desligar a CSP de uma rota.

### Cookies montados pelo Rust

Cookies definidos pelo app (`cookies().set()` ou `Set-Cookie` num route handler
ou no proxy) são montados pelo Rust: `HttpOnly` e `SameSite=Lax` por padrão,
`Secure` como nos cookies de sessão, nome, valor e atributos validados (sem
injeção de atributos), e o `rr_session` recusado. O cookie de sessão também não
aparece em `headers()` nem em `cookies()`, e o proxy não consegue trocá-lo.

### Headers de segurança

Toda resposta sai com estes headers, inclusive as dos route handlers, do proxy e os `401`/`403`/`405`/`413`/`429` do Rust:

| Header | Valor | Como mudar |
|---|---|---|
| `X-Content-Type-Options` | `nosniff` | — |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | — |
| `X-Frame-Options` | `SAMEORIGIN` | `--frame-options deny\|sameorigin\|off` |
| `Strict-Transport-Security` | não sai | `--hsts <segundos>` |
| `Content-Security-Policy` (páginas) | com nonce, veja abaixo | `--csp strict\|report-only\|off`, `--csp-policy` |

Todos também podem vir da seção `server` do [`oxact.config.ts`](configuracao#oxact-config-ts) (`csp`, `frameOptions`, `referrerPolicy`, `hsts`, `rateLimit`, `compression`); uma flag ou variável de ambiente vence a config.

Ligue o HSTS só se o domínio inteiro tiver HTTPS: o navegador passa a recusar HTTP pelo tempo do `max-age`.

### Content-Security-Policy com nonce

Cada página sai com um nonce novo, gerado no Rust e passado ao React. O React o põe em todos os scripts que gera: o entry do cliente, o script de hidratação e os scripts que completam cada Suspense. A política padrão:

```text
script-src 'self' 'nonce-…'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'
```

Ela bloqueia scripts inline injetados (o caminho comum de um XSS) e scripts de outros domínios. Estilos, imagens, fontes e `fetch` ficam livres. Para um script inline do próprio app, use o nonce:

```tsx app/layout.tsx
import { useNonce } from "@oxact/client";

export function Tema() {
  return <script nonce={useNonce()} dangerouslySetInnerHTML={{ __html: "document.documentElement.dataset.tema = localStorage.tema ?? 'claro'" }} />;
}
```

Para liberar um script de terceiros ou fechar mais a política, passe a sua; `{nonce}` vira o nonce da resposta:

```bash
$ ./app --csp-policy "script-src 'self' 'nonce-{nonce}' https://plausible.io; img-src 'self' data:; object-src 'none'"
```

`--csp report-only` envia a mesma política como `Content-Security-Policy-Report-Only`: o navegador só avisa no console, bom para testar antes de ligar. No `npm run dev` a CSP fica desligada, porque o Vite injeta scripts para o HMR.

:::nota Páginas em cache (ISR)
O HTML guardado leva o nonce da renderização que o gerou, e as respostas do cache repetem a CSP com esse mesmo nonce até a página ser regenerada. Qualquer visitante vê esse nonce. A proteção contra scripts injetados continua, mas o nonce não muda a cada resposta. É a mesma limitação do Next, onde usar nonce obriga a renderização dinâmica.
:::

### IP do cliente atrás de um proxy

O rate limit conta por IP. Sem configuração, o IP é o da conexão TCP. Atrás de um proxy ou balanceador, todas as requisições chegam do IP dele e dividiriam uma cota só. Diga quais proxies são confiáveis:

```bash
$ env OXACT_TRUSTED_PROXIES=10.0.0.0/8,127.0.0.1 ./app
```

O servidor lê o `X-Forwarded-For` da direita para a esquerda e para no primeiro IP que não está na lista: esse é o cliente. O que vem antes dele pode ter sido escrito pelo próprio cliente e é ignorado. Conexões que não vêm de um proxy da lista usam o IP do socket. Não use `0.0.0.0/0`: qualquer um escolheria o próprio IP.

### Rate limit em todas as rotas

O `rateLimit` de cada action vale sempre. Para limitar também as páginas e o `/_oxact/data`, ligue o limite global por IP:

```bash
$ ./app --rate-limit 300/60
```

São 300 requisições por minuto por IP, somando páginas, dados e actions. Os arquivos estáticos não contam. Acima do limite, a página responde `429` e a action responde o código `rate_limited`.

### Erros sem detalhes

- Erro numa página: a resposta é `500` com o `error.tsx` mais próximo; em produção, `error.message` é genérico e `error.digest` aponta para a pilha, que vai só para o log do servidor.
- Erro inesperado numa action: a resposta é `500` com `{ "code": "internal" }`. Só um `ActionError` lançado por você leva a mensagem ao cliente.
- Falha no runtime antes do HTML sair: `500` com o texto `Internal Server Error`.

## O que fica com o app

O framework não faz estas coisas por você:

- **Autorização por registro.** A policy diz quem pode chamar a action. Se a tarefa 42 é do usuário `ana`, confira isso na action (`where autor = ${session.user}`).
- **Regras de negócio no input.** O schema valida formato. Limites que dependem do banco (saldo, estoque) são código seu.
- **HTML vindo do usuário.** O React escapa texto. `dangerouslySetInnerHTML` com conteúdo do usuário é XSS.
- **Scripts de terceiros na CSP.** A política padrão só aceita scripts do próprio site ou com o nonce. Analytics e widgets precisam entrar no `--csp-policy`.

## Checklist de produção

:::passos
### Defina um `OXACT_SECRET` forte
Gere com `openssl rand -base64 48`, guarde fora do repositório e use o mesmo valor em todas as réplicas. Sem ele, o servidor gera uma chave aleatória a cada início e avisa no log: `OXACT_SECRET não definido: sessões não sobrevivem a um restart`.

### Sirva só por HTTPS
Coloque um proxy com TLS na frente e não use `--insecure-cookies`. Ative o HSTS com `--hsts 31536000` (ou no proxy). Veja [Deploy](deploy).

### Informe os proxies confiáveis
Atrás de um proxy, defina `OXACT_TRUSTED_PROXIES` com o IP ou a faixa dele. Sem isso, o rate limit conta todos os usuários como um só.

### Escolha a policy mais restrita que funciona
`"public"` só para o que um visitante anônimo pode fazer. Use `"authenticated"` ou `{ roles: [...] }` no resto, e confira o dono do registro dentro da action.

### Ajuste o `rateLimit` das actions sensíveis
Login, cadastro, envio de e-mail e qualquer action cara pedem um limite menor que o padrão (60 por minuto):

```ts
rateLimit: { max: 5, perSeconds: 60 }
```

### Valide o input com schemas estritos
Limite tamanhos (`.max()`), formatos (`.email()`, `.uuid()`) e intervalos. O Rust recusa o que não bate com o schema antes do seu código rodar.

### Não guarde segredos na sessão
`session.data` é legível pelo usuário. Guarde só identificadores e papéis (`roles`), e busque o resto no banco.

### Libere o mínimo em `OXACT_ALLOW_NET`
Liste cada host que o servidor precisa acessar. Evite `*`.

### Use parâmetros no SQL
`db.sql` transforma cada `${valor}` em parâmetro. Nunca monte SQL concatenando texto do usuário em `db.query` ou `db.execute`.
:::
