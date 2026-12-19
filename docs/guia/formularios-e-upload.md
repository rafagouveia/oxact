# Formulários e upload

## Formulário que funciona sem JavaScript

```tsx
import { useActionState } from "react";
import { deixarRecado } from "./actions";   // action({ input, policy }, ...)

const [estado, enviar, enviando] = useActionState(deixarRecado, null);

<form action={enviar}>
  <input name="texto" />
  <button disabled={enviando}>Enviar</button>
  {estado && !estado.ok ? <p>{estado.error.issues?.[0]?.message ?? estado.error.message}</p> : null}
</form>
```

- **Com JS**: o React chama a action pelo caminho de sempre (JSON, ou
  multipart com arquivo), sem recarregar.
- **Sem JS**: o SSR gera `method="post"`, `action=""` e o campo oculto
  `$ACTION_ID_<id>`; o navegador manda o formulário para a própria URL.
- O Rust valida igual (ADR-0003): mesma origem (sem header próprio, que sem JS
  não dá para mandar) → só o primeiro campo (o id, até 512 bytes) → action,
  sessão, policy e rate limit → o resto do corpo e o JSON Schema.
- Deu certo: **303** para a mesma página ou para o `redirect()` da action
  (com o `Set-Cookie` se a sessão mudou). Validação falhou: a página de novo,
  com o estado no `useActionState` (nunca do cache).
- Sem o Flight (`decodeAction`/`decodeFormState`, ADR-0014): o React recebe
  um `formState` montado pelo Rust. Implementação: `crates/server/src/forms.rs`.

Com `useActionState(action, null)` a action devolve `ActionState` em vez de
lançar: `{ ok: true, data }` ou `{ ok: false, error: { code, message, issues } }`.
Chamada direta (`await action(input)`) continua lançando `ActionError`.
`redirect()` numa action navega no cliente (com JS) ou vira o 303 (sem JS).

## Upload

```ts
export const trocarFoto = action(
  {
    input: z.object({ legenda: z.string(), foto: z.file() }),
    policy: "authenticated",
    upload: { maxBytes: 2 * 1024 * 1024, maxFiles: 1, types: ["image/png", "image/*"] },
  },
  async ({ foto }) => ({ bytes: (await foto.bytes()).length, tipo: foto.type }),
);
```

- Padrões: `maxBytes` 10 MiB, `maxFiles` 10, `types` qualquer um. Sem
  `upload`, a action recusa multipart (415).
- O portão inteiro (CSRF, sessão, policy, rate limit) roda **antes de ler o
  corpo**; `Content-Length` acima do limite é 413 na hora.
- Multipart em streaming (`multer`), cada arquivo numa pasta temporária da
  requisição (0700), apagada quando a action termina.
- O tipo vem dos **magic bytes** (`crates/security/src/sniff.rs`), não do
  header; é o `File.type` que o JS recebe. SVG só com `image/svg+xml` explícito.
- O JS recebe um `File` (`instanceof File`) lido sob demanda por token
  (`bytes()`, `text()`, `stream()`, `slice()`), nunca um caminho.
- O schema valida os campos de texto no Rust; os de arquivo, pelos limites
  acima e pelo Zod no JS.

## `<Form>`

```tsx
import { Form } from "@oxact/client";
<Form action="/busca"><input name="q" /><button>Buscar</button></Form>
```

GET comum sem JS; com JS, navegação no cliente com os campos na query e
prefetch da rota quando o formulário aparece (como o `next/form`).
