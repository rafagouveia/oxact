---
titulo: Actions e formulários
descricao: Funções do servidor chamadas pelo navegador, com validação, policy e rate limit aplicados pelo Rust antes do seu código.
---

Nesta página você vai escrever uma server action, chamá-la do navegador com tipos e entender o que o Rust verifica antes de o seu código rodar. Uma action é uma função TypeScript que roda no servidor; no navegador ela vira uma chamada HTTP.

## Escrevendo uma action

Actions moram em arquivos que começam com `"use server"`. Cada export é criado com `action()`, que recebe o schema de entrada (Zod 4), a policy e, se quiser, um rate limit.

```ts app/tarefas/actions.ts
"use server";

import { ActionError, action } from "@oxact/server/actions";
import { revalidateTag } from "@oxact/server/cache";
import { db } from "@oxact/server/db";
import { z } from "zod";

export const criarTarefa = action(
  {
    input: z.object({ titulo: z.string().trim().min(3).max(80) }),
    policy: "authenticated",
    rateLimit: { max: 10, perSeconds: 60 },
  },
  async ({ titulo }, { session }) => {
    if (titulo.toLowerCase() === "proibido") throw new ActionError("título não permitido");
    const { lastInsertId } = await db.execute(
      "insert into tarefas (titulo, autor) values (?, ?)",
      [titulo, session.user],
    );
    revalidateTag("tarefas");
    return { id: lastInsertId, titulo };
  },
);
```

| Opção | Valores | O que faz |
|---|---|---|
| `input` | schema Zod 4 | Vira JSON Schema para o Rust e valida de novo no JS. |
| `policy` | `"public"`, `"authenticated"` ou `{ roles: ["admin"] }` | Quem pode chamar. Obrigatória: não existe action sem policy. |
| `rateLimit` | `{ max, perSeconds }` | Chamadas por IP nessa action. Padrão: 60 por 60 segundos. |

O handler recebe a entrada já validada e `{ session }`. A sessão tem `user`, `data`, `signIn()` e `signOut()` (veja [Sessão e login](sessao)). O que ele devolve vira JSON.

Regras do arquivo `"use server"`: só `export const nome = action(…)`. `export default`, `export *` e reexportar de outro módulo dão erro no build.

### Limites do schema

O Rust valida o JSON Schema gerado do Zod. Por isso:

- `.transform()` não pode ser representado em JSON Schema: em produção o servidor não sobe; em dev, a chamada dá 500.
- `z.coerce.number()` vira `{ "type": "number" }`: uma string `"5"` é recusada com 422. Converta no cliente antes de chamar.
- Campos com `.default()` continuam obrigatórios para o Rust. Para um campo opcional, use `.optional()` e trate a falta no handler.
- Objetos não aceitam campos extras (`additionalProperties: false`).
- `.trim()` e refinamentos rodam no JS, depois do Rust.

## Chamando do navegador

Importe a action num componente e chame como uma função. O tipo da entrada e do retorno vem da definição.

```tsx app/tarefas/nova-tarefa.tsx
import { isActionError } from "@oxact/client";
import { useState } from "react";
import { criarTarefa } from "./actions";

export function NovaTarefa() {
  const [mensagem, setMensagem] = useState<string | null>(null);

  async function criar(form: FormData) {
    try {
      const tarefa = await criarTarefa({ titulo: String(form.get("titulo") ?? "") });
      setMensagem(`"${tarefa.titulo}" criada`);
    } catch (erro) {
      setMensagem(isActionError(erro) ? erro.message : "erro inesperado");
    }
  }

  return (
    <form action={criar}>
      <input name="titulo" />
      <button type="submit">Criar</button>
      {mensagem ? <p>{mensagem}</p> : null}
    </form>
  );
}
```

Também dá para passar a action direto: `<form action={criarTarefa}>`. O `FormData` vira um objeto (campos repetidos viram lista) e os valores chegam como string. Isso combina com schemas só de strings; para números, converta antes como no exemplo. O mesmo vale para `useActionState`: o último `FormData` dos argumentos é a entrada.

:::nota O código da action não vai para o navegador
No bundle do cliente, o módulo `"use server"` inteiro é trocado por um stub: uma função que faz `POST /_oxact/action/<id>` com o header `x-oxact-action: 1`. O código da action e os imports dela (banco, segredos) ficam só no servidor.
:::

A chamada rejeita com `ActionError`. Use `isActionError(erro)` para conferir e leia:

- `erro.code`: `validation`, `unauthenticated`, `forbidden`, `rate_limited`, `csrf`, `not_found`, `bad_request`, `payload_too_large`, `action` ou `internal`;
- `erro.message`: a mensagem que você lançou com `new ActionError("…")`;
- `erro.issues`: lista de `{ path, message }` nos erros de validação, com `path` no formato `/titulo`.

Erros que não são `ActionError` aparecem no log do servidor e chegam ao navegador só como `internal`, sem detalhes.

## O que o Rust verifica antes

<div data-widget="action"></div>

Nenhuma linha do seu JS roda antes destas verificações, nesta ordem:

| # | Verificação | Se falhar |
|---|---|---|
| 1 | `Content-Length` de até 1 MiB (JSON) | 413 |
| 2 | CSRF: header `x-oxact-action: 1` e mesma origem (`Sec-Fetch-Site: same-origin` ou, sem ele, `Origin` igual ao `Host`) | 403 `csrf` |
| 3 | A action existe | 404 `not_found` |
| 4 | Sessão: o cookie `rr_session` é lido e a assinatura conferida. Cookie ausente, adulterado ou vencido conta como "sem sessão" | — |
| 5 | Policy da action | 401 `unauthenticated` (sem sessão) ou 403 `forbidden` (sem o papel) |
| 6 | Rate limit por IP e por action | 429 `rate_limited` |
| 7 | Só agora o corpo é lido: até 1 MiB de JSON, ou o `upload` da action em multipart | 413 `payload_too_large` |
| 8 | Entrada contra o JSON Schema (com arquivos, só os campos de texto) | 422 `validation`, com `issues` |

Até o passo 6 nenhum byte do corpo foi lido. Duas checagens de formato ficam entre elas: `content-type` diferente de `application/json` (ou `multipart/form-data` numa action com `upload`) dá 415, e um corpo que não é JSON com `input` dá 400. O stub do cliente sempre manda o formato certo. Arquivos e formulários sem JavaScript estão em [Formulários](actions#formularios).

Depois disso o JS roda. Um `ActionError` lançado no handler vira 400 com code `action`; um erro de validação do próprio Zod (um `.refine`, por exemplo) vira 422.

:::aviso Rate limit atrás de proxy
O IP usado é o da conexão TCP. O `X-Forwarded-For` ainda não é lido: atrás de um proxy reverso, todos os clientes dividem o mesmo limite.
:::

O 413 sai em JSON, com code `payload_too_large`: no navegador ele chega como `ActionError` com esse code.

## Atualizando a tela depois

Quando a action termina bem, o cliente recarrega os dados da rota atual (o loader roda de novo). Não é preciso fazer nada para a página mostrar o que mudou.

Para páginas e trechos em cache, invalide explicitamente:

```ts
import { revalidatePath, revalidateTag } from "@oxact/server/cache";

revalidateTag("tarefas");    // páginas ISR, <Cached> e cache de dados com essa tag
revalidatePath("/tarefas");  // páginas ISR desse caminho, com qualquer query
```

Detalhes em [Cache e ISR](cache#invalidacao).

## Um hook para formulários

Num app com vários formulários, vale juntar "enviando…" e os erros num hook. Este é o padrão do exemplo de estoque:

```ts app/_lib/use-acao.ts
import { isActionError } from "@oxact/client";
import { useCallback, useState } from "react";

interface Estado {
  pendente: boolean;
  erro: string | null;
  /** Mensagem por campo: "titulo" → "muito curto". */
  campos: Record<string, string>;
}

export function useAcao<I, R>(acao: (input: I) => Promise<R>) {
  const [estado, setEstado] = useState<Estado>({ pendente: false, erro: null, campos: {} });

  const executar = useCallback(
    async (input: I): Promise<R | undefined> => {
      setEstado({ pendente: true, erro: null, campos: {} });
      try {
        const resultado = await acao(input);
        setEstado({ pendente: false, erro: null, campos: {} });
        return resultado;
      } catch (erro) {
        if (!isActionError(erro)) {
          setEstado({ pendente: false, erro: "Erro inesperado. Tente de novo.", campos: {} });
          return undefined;
        }
        const campos = Object.fromEntries(erro.issues.map((i) => [i.path.replace(/^\//, ""), i.message]));
        const mensagens: Record<string, string> = {
          unauthenticated: "Entre para continuar.",
          validation: "Confira os campos destacados.",
          rate_limited: "Muitas tentativas. Espere um pouco.",
        };
        setEstado({ pendente: false, erro: mensagens[erro.code] ?? erro.message, campos });
        return undefined;
      }
    },
    [acao],
  );

  return { ...estado, executar };
}
```

No componente:

```tsx
const criar = useAcao(criarTarefa);

<button disabled={criar.pendente} onClick={() => criar.executar({ titulo })}>
  {criar.pendente ? "Criando…" : "Criar"}
</button>
{criar.campos.titulo ? <span className="erro">{criar.campos.titulo}</span> : null}
{criar.erro ? <p role="alert">{criar.erro}</p> : null}
```

## Formulários {#formularios}

Esta parte liga um `<form>` a uma action de um jeito que funciona com e sem JavaScript, mostra os erros com `useActionState`, recebe arquivos e faz buscas com o `<Form>`.

### Um formulário que funciona sem JavaScript

Passe a action direto para o `action` do formulário:

:::abas
```ts app/recados/actions.ts
"use server";

import { redirect } from "@oxact/client";
import { action } from "@oxact/server/actions";
import { z } from "zod";

export const deixarRecado = action(
  { input: z.object({ texto: z.string().trim().min(3).max(80) }), policy: "public" },
  async ({ texto }) => {
    // ... grava o recado
    redirect(`/recados?novo=${encodeURIComponent(texto)}`);
  },
);
```
```tsx app/recados/page.tsx
import { useActionState } from "react";
import { deixarRecado } from "./actions";

export default function Recados() {
  const [estado, enviar, enviando] = useActionState(deixarRecado, null);
  return (
    <form action={enviar}>
      <input name="texto" />
      <button disabled={enviando}>Enviar</button>
      {estado && !estado.ok ? <p role="alert">{estado.error.issues?.[0]?.message ?? estado.error.message}</p> : null}
    </form>
  );
}
```
:::

O mesmo formulário tem dois caminhos:

- **Com JavaScript**, o React intercepta o envio e chama a action pelo caminho de sempre (`POST /_oxact/action/<id>`, JSON ou multipart). A página não recarrega.
- **Sem JavaScript** (JS desligado, script que ainda não carregou, conexão ruim), o navegador envia o formulário para a própria URL. O SSR gerou `method="post"`, `action=""` e um campo oculto `$ACTION_ID_<id>`.

O Rust trata o envio sem JS com as mesmas regras do caminho JSON:

| # | Verificação | Se falhar |
|---|---|---|
| 1 | Mesma origem (`Sec-Fetch-Site` ou `Origin` igual ao `Host`). Sem JS não dá para mandar o header `x-oxact-action` | 403 |
| 2 | O id da action: só o primeiro campo é lido (até 512 bytes) | sem id (ou com o `$ACTION_REF_` do Flight): `405`, sem JS; página só recebe POST de action |
| 3 | A action existe, sessão, policy e rate limit | 404, 401/403, 429 |
| 4 | Limite do corpo (1 MiB, ou o `upload` da action) e o JSON Schema dos campos | 413, ou a página de novo com o erro |

Deu certo: **303** para a mesma página (com a mesma query) ou para o destino do `redirect()` da action, com o `Set-Cookie` se a sessão mudou. É o padrão POST/redirect/GET: recarregar a página não reenvia o formulário.

A validação falhou: a página é renderizada de novo, com o estado da action no `useActionState`. É o mesmo valor que o hook recebe com JavaScript, então o mesmo JSX mostra o erro nos dois casos. Essa resposta nunca vem nem vai para o cache.

:::nota Nada de Flight
O Next usa o formato Flight do React (`decodeAction`/`decodeFormState`) para isso. O Oxact não: o formato é o dele, validado em Rust antes de qualquer JS (veja o `docs/adr/0014-react-server-components.md`).
:::

### `useActionState`

Com `useActionState(action, null)`, a action **devolve** um estado em vez de lançar:

```ts
type ActionState<R> =
  | { ok: true; data: R }
  | { ok: false; error: { code: string; message: string; issues?: { path: string; message: string }[] } };
```

- `issues` traz um item por campo, com o caminho em JSON Pointer (`/texto`).
- Quem chama a action direto (`await deixarRecado({ texto })`) continua recebendo o valor ou um `ActionError`, como em [Server actions](actions).
- `redirect()` dentro da action navega no cliente (com JS) ou vira o 303 (sem JS).
- Sem `useActionState` (`<form action={deixarRecado}>`), o formulário funciona igual, mas sem JS o erro de validação só volta como a página de novo, sem a mensagem.

As mensagens de `issues` vêm da validação em Rust (o JSON Schema gerado do Zod), em inglês. Para textos próprios, valide de novo no handler e lance `ActionError` com os seus `issues`.

### Upload de arquivos

Declare `upload` na action e use `z.file()` no schema:

```ts app/perfil/actions.ts
"use server";

import { action } from "@oxact/server/actions";
import { z } from "zod";

export const trocarFoto = action(
  {
    input: z.object({ legenda: z.string().max(60), foto: z.file() }),
    policy: "authenticated",
    upload: { maxBytes: 2 * 1024 * 1024, maxFiles: 1, types: ["image/png", "image/jpeg", "image/webp"] },
  },
  async ({ legenda, foto }, { session }) => {
    const bytes = await foto.bytes();   // lido agora, do disco
    // ... grava no seu storage
    return { nome: foto.name, tipo: foto.type, tamanho: foto.size };
  },
);
```

```tsx
<form action={trocarFoto}>
  <input name="legenda" />
  <input type="file" name="foto" accept="image/*" />
  <button>Enviar</button>
</form>
```

Com arquivo no `FormData`, o cliente manda `multipart/form-data` (sem arquivo, continua JSON). Sem JS, o formulário já sai com `enctype="multipart/form-data"`.

| Opção | Padrão | O que faz |
|---|---|---|
| `maxBytes` | 10 MiB | Bytes somados de todos os arquivos |
| `maxFiles` | 10 | Quantidade de arquivos |
| `types` | qualquer um | Tipos aceitos: `"image/png"`, `"image/*"`, `"application/pdf"`… |

Antes de qualquer JS:

- **O portão vem antes do corpo.** CSRF, sessão, policy e rate limit rodam sem ler nenhum byte do corpo. Um `Content-Length` acima do limite dá 413 na hora.
- **O tipo vem dos bytes**, não do header que o navegador mandou. Um PDF renomeado para `.png` é recusado (422, `issues` em `/foto`). O `File.type` que a action recebe é o detectado. SVG só passa se `image/svg+xml` estiver na lista: `image/*` não o inclui.
- **Os arquivos vão para o disco**, numa pasta temporária só da requisição (permissão 0700), e são apagados quando a action termina. O JS recebe um `File` de verdade (`instanceof File`, `z.file().max()` e `.mime()` funcionam), mas os bytes só são lidos quando você chama `bytes()`, `text()`, `arrayBuffer()` ou `stream()`.
- **O schema valida os campos de texto** no Rust; os campos de arquivo são conferidos pelos limites acima e pelo Zod no JS.

:::aviso Leia o arquivo dentro da action
Depois que a action responde, o arquivo temporário some. Guardar o `File` para ler depois (num `after()`, por exemplo) falha.
:::

Uma action sem `upload` recusa `multipart/form-data` (415).

### `<Form>`: buscas e filtros

Para formulários que só mudam a URL (busca, filtros, paginação), use o `<Form>`:

```tsx app/produtos/page.tsx
import { Form, useSearchParams } from "@oxact/client";

export default function Produtos() {
  const busca = useSearchParams().get("q") ?? "";
  return (
    <Form action="/produtos">
      <input name="q" defaultValue={busca} />
      <button>Buscar</button>
    </Form>
  );
}
```

- Sem JS, é um `<form method="get">` comum.
- Com JS, o envio vira uma navegação no cliente (sem recarregar), com os campos na query, como o `next/form`.
- A rota de destino é buscada antes, quando o formulário aparece na tela (`prefetch={false}` desliga). `replace` troca a entrada do histórico.
- Com uma server action no `action`, o `<Form>` é só um `<form>`.

## Chamando uma action no servidor

Uma action também pode ser chamada direto de outro código do servidor (outra action, por exemplo). Nesse caso a entrada é validada pelo Zod, mas não há verificações do Rust e a sessão vem vazia (`user` é `null`).
