---
titulo: PPR
descricao: O shell da página sai do cache do Rust no primeiro byte, mesmo com sessão; só os buracos rodam a cada requisição. E o aquecimento pelo tráfego depois de um restart.
---

Uma página com PPR (*partial prerendering*) tem duas partes:

- o **shell**: tudo o que é igual para todos (layout, navegação, a vitrine, o
  rodapé). É pré-renderizado uma vez, **sem sessão nem headers**, e fica no
  cache do Rust;
- os **buracos**: os `<Suspense>` que leem a requisição (sessão, `cookies()`,
  `headers()`, `connection()`) ou um `<Dynamic>`. Rodam a cada requisição.

Na requisição, o Rust manda o shell no primeiro byte, sem rodar JS, e em
paralelo pede ao isolate só os buracos, que chegam no mesmo stream.

## Ligar numa rota

```ts app/vitrine/page.server.ts
export const ppr = true;
// Opcional: prazo, tags e query do shell (sem isto, vale até um revalidate).
export const cache = { revalidate: 3600, tags: ["vitrine"] };

export async function loader() {
  return { produtos: await listarProdutos() }; // roda no prerender, sem sessão
}
```

```tsx app/vitrine/page.tsx
import { Dynamic, useSession } from "@oxact/client";

export default function Vitrine({ data }: PageProps<Data>) {
  return (
    <main>
      <Lista produtos={data.produtos} />            {/* shell */}
      <Dynamic fallback={<p>carregando…</p>}>       {/* buraco */}
        <Saudacao />
      </Dynamic>
    </main>
  );
}

function Saudacao() {
  const session = useSession();
  return <p>{session ? `Olá, ${session.user}` : "Olá, visitante"}</p>;
}
```

## Como os buracos são marcados

| No shell (prerender) | O que acontece |
|---|---|
| `useSession()`, `headers()`, `cookies()`, `connection()` num componente | o `<Suspense>`/`<Dynamic>` mais próximo vira buraco |
| `<Dynamic fallback>…</Dynamic>` | buraco explícito, sem ler nada |
| `<Suspense>` que espera I/O (fetch, banco) | buraco (o prerender não espera I/O) |
| `cache.wrap`, `"use cache"`, `<Cached>` | entra no shell (o prerender espera o cálculo e renderiza de novo) |
| leitura da requisição **fora** de qualquer `<Suspense>` | **erro de build**: o shell não completa |
| `headers()`/`cookies()` no **loader** ou no `generateMetadata` | **erro**: eles rodam no prerender |

O fallback do `<Suspense>` vai no shell, então ele também não pode ler a
requisição. Um padrão comum é o crachá do usuário no layout:

```tsx
<Dynamic fallback={<Link href="/conta">Entrar</Link>}>
  <UserBadge />
</Dynamic>
```

Nas rotas sem `ppr`, `<Dynamic>` é um `<Suspense>` comum: renderiza na hora.

## Segurança: o shell nunca vê a requisição

O prerender recebe só a URL canônica (a query fora de `cache.query` some), o
marcador do nonce e os módulos do cliente. Não há sessão, cookie nem header
para vazar, mesmo que o código tente lê-los: quem lê vira buraco. O teste
`tests/smoke/ppr.mjs` confere que o shell é byte a byte o mesmo com e sem
sessão, cookie e header.

**CSP**: o shell é compartilhado, o nonce não. O prerender usa um marcador
aleatório, e o Rust troca pelo nonce de cada resposta ao enviar.

## Cache, invalidação e headers

- `revalidateTag("vitrine")` e `revalidatePath("/vitrine")` derrubam o shell,
  como no ISR. A próxima requisição segue o SSR (MISS) e o shell é refeito em
  segundo plano.
- A resposta com buracos é `private, no-store`, com `x-oxact-cache:
  HIT|STALE|MISS` e `x-oxact-ppr: resume`.
- O header `Link` (preload de CSS, fontes, imagem `priority`) vem do shell.
- A compressão em streaming vale para o shell e os buracos juntos.
- O `npm run build` pré-renderiza o shell de cada rota com `ppr` para
  conferir; o shell guardado nasce no primeiro acesso (ou no aquecimento).
- Em `npm run dev`, cada requisição faz o prerender e o resume (nada é
  guardado), e `x-oxact-cache` é `DEV`.

## Limites

- No modo RSC (`rsc: true`), `ppr` é erro de build.
- `notFound()`/`redirect()` num buraco não mudam o status (o shell já saiu).
- Uma página que lê `searchParams` fora da lista `cache.query` vê só a lista.
- `<Script>` registrado dentro de um buraco não entra no `<head>`.

## Aquecimento pelo tráfego

Depois de um restart, o ISR e os shells começam frios. Com `server.warm`, o
binário conta os hits das URLs cacheáveis (ISR, SSG ou PPR), grava as mais
acessadas em `warm.json` e, no boot seguinte, as renderiza **antes de ouvir a
porta**:

```ts oxact.config.ts
export default defineConfig({
  server: {
    warm: { dir: ".oxact", top: 100, interval: 60, budgetMs: 10000 },
  },
});
```

| Opção | Padrão | |
|---|---|---|
| `dir` | `.oxact` | onde fica o `warm.json` (`OXACT_WARM_DIR` troca e liga) |
| `top` | 100 | quantas URLs gravar e aquecer (`OXACT_WARM_TOP` troca) |
| `interval` | 60 | segundos entre gravações (o SIGTERM também grava) |
| `budgetMs` | 10000 | teto do aquecimento no boot; `0` aquece em segundo plano |
| `record` | `true` | `false`: só aquece, não conta nem grava |

- Só entram requisições **sem sessão** e a URL **canônica** (a query fora de
  `cache.query` da rota já foi descartada).
- A memória é limitada: no máximo `8 × top` contadores; cheio, os contadores
  caem pela metade e as URLs frias saem.
- O aquecimento passa pela borda inteira (regras da config, proxy, policies)
  como uma requisição anônima.
- `npm run build -- --warm warm.json` faz o mesmo no build: as URLs cacheáveis
  do arquivo entram no executável e o primeiro acesso já é HIT.

Os números (TTFB, CPU por requisição e taxa de HIT depois de um restart) estão no `docs/BENCHMARKS.md#ppr-e-aquecimento-fase-15`.

## Com o resto do Oxact

O porquê das escolhas está no `docs/adr/0017-ppr-nativo.md`.

- **Draft mode** ([preview](cache#rascunho)): em preview não há PPR (a página sai inteira, renderizada na hora e `private, no-store`), o warm não conta a requisição e o `"use cache"` calcula na hora, sem ler nem gravar o cache. `draftMode()` no loader de uma rota com `ppr` vale `false` no prerender.
- **i18n**: o shell é um por locale (o caminho interno já leva o locale, `/pt/vitrine`). `getLocale()` funciona no shell, e o `"use cache"` põe o locale na chave.
- **Cache distribuído** ([Redis e disco](cache#entre-replicas-e-restarts)): o shell vai para o L1 e o L2 com o hash do build, como as páginas ISR. Outra réplica (ou o próximo boot, com disco) o serve sem pré-renderizar de novo, e a rota com PPR chega a ela pelo mesmo canal das rotas ISR. `revalidateTag` propaga entre réplicas.
- **Restart sem downtime** (`--handoff`): a instância antiga grava o `warm.json` e manda as URLs quentes no socket de controle; a nova aquece o cache com elas antes de assumir (até 20 s), enquanto a antiga ainda atende.
- **Sessão** com renovação deslizante: o `Set-Cookie` da renovação sai nos headers, antes do shell; os buracos veem a mesma sessão.
- **OpenTelemetry**: spans `ppr shell` (com `HIT`, `STALE`, `MISS` ou `DEV`) e `ppr resume` (até o último pedaço dos buracos), filhos da requisição.
