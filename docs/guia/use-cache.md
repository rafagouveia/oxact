# `"use cache"`

Açúcar sobre [`cache.wrap`](cache-e-isr.md#cache-de-dados) e o cache de
fragmento, para quem vem do Next. Não é uma matriz de cache nova: o resultado
vai para o mesmo cache do Rust, com HIT, STALE e MISS.

```ts
import { cacheLife, cacheTag } from "@oxact/server/cache";

export async function produtos(categoria: string) {
  "use cache";
  cacheLife("minutes");
  cacheTag("produtos");
  return db.query("select * from produtos where categoria = ?", [categoria]);
}
```

```tsx
// Componente: o HTML fica no cache de fragmento (como o <Cached>).
function Avaliacoes({ id }: { id: number }) {
  "use cache";
  cacheLife("hours");
  return <Estrelas id={id} />;
}
```

## Regras

- **Função `async`** (o resultado precisa ser JSON) ou **componente** (nome
  com maiúscula, sem `async`).
- **Só no nível do módulo.** Numa função interna, as variáveis capturadas não
  entrariam na chave: é erro de build. `"use cache"` no topo do arquivo também.
- **A chave** é o arquivo, o nome, o hash do módulo (um deploy com código novo
  não lê o resultado do velho) e os argumentos (ou as props) serializados com
  as chaves em ordem. Função, `Map`, instância de classe ou objeto circular
  como argumento é erro; argumentos acima de 4 KB também.
- **Sem requisição lá dentro.** `headers()`, `cookies()`, `connection()` e
  `useSession()` são erro de build (se importados do oxact) e, de novo, em
  execução. O resultado é compartilhado entre usuários: passe o que precisar
  como argumento.
- No navegador (um componente que hidrata), é uma função comum.
- Com PPR, o resultado entra no shell.
- Com i18n, o locale entra na chave; em draft mode, calcula na hora, sem cache.

## `cacheLife` e `cacheTag`

| Perfil | `revalidate` | `expire` |
|---|---:|---:|
| `"seconds"` | 1 s | 1 min |
| `"minutes"` | 1 min | 1 h |
| `"hours"` | 1 h | 1 dia |
| `"days"` | 1 dia | 1 semana |
| `"weeks"` | 1 semana | 30 dias |
| `"max"` | 30 dias | 1 ano |
| padrão | 15 min | 1 dia |

Depois de `revalidate`, a função devolve o valor velho e recalcula atrás (uma
vez por chave); depois de `expire`, o valor some. `cacheLife({ revalidate: 30,
expire: 600 })` também vale. Num componente, `revalidate` é o prazo do HTML.

`cacheTag("produtos")` dá a tag para `revalidateTag("produtos")` invalidar.

## O que não existe (de propósito)

`unstable_cache`, `updateTag`, `refresh`, `revalidateTag(tag, perfil)` e
`"use cache: private"`. O refresh depois de uma action já lê o que ela gravou,
e a regra para dado de usuário continua a mesma: não vai para cache
compartilhado.

No build nativo (`--native`), `"use cache"` é erro de build (o transform é do
plugin do Vite).
