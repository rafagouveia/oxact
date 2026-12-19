# Draft mode (preview)

Pré-visualização de conteúdo de CMS com um cookie assinado pelo Rust que tira a requisição do ISR, do SSG e do cache de fragmentos.

No site: `/docs/draft-mode`.

O draft mode mostra o rascunho do CMS a quem está editando, enquanto o resto
do mundo continua recebendo a página do cache. É o `draftMode()` do Next, em
`@oxact/server/headers`.

## Ligar e desligar

Um route handler protegido por segredo liga o preview e manda para a página:

```ts app/api/preview/route.ts
import { draftMode } from "@oxact/server/headers";
import { PREVIEW_SECRET } from "../../_segredos";

export async function GET(request: Request) {
  const url = new URL(request.url);
  if (url.searchParams.get("secret") !== PREVIEW_SECRET) {
    return new Response("segredo inválido", { status: 401 });
  }
  (await draftMode()).enable();
  const slug = url.searchParams.get("slug") ?? "";
  // Só caminhos do app: nada de redirect aberto.
  const destino = slug.startsWith("/") && !slug.startsWith("//") ? slug : "/";
  return new Response(null, { status: 307, headers: { location: destino } });
}
```

```ts app/api/preview/sair/route.ts
import { draftMode } from "@oxact/server/headers";

export async function GET() {
  (await draftMode()).disable();
  return new Response(null, { status: 307, headers: { location: "/" } });
}
```

O CMS aponta o botão "pré-visualizar" para
`/api/preview?secret=...&slug=/blog/meu-post`.

> **De onde vem o segredo.**
> O servidor não tem `process.env` em tempo de execução. Um módulo importado só
> por código do servidor (route handlers, `page.server.ts`) nunca vai para o
> navegador: `app/_segredos.ts` pode exportar o valor, vindo do `define` do
> `vite.config.ts` no build (`PREVIEW_SECRET: JSON.stringify(process.env.PREVIEW_SECRET)`).

## Na página

```ts app/blog/[slug]/page.server.ts
import { draftMode } from "@oxact/server/headers";

export const cache = { revalidate: 3600, tags: ["posts"] };

export async function loader({ params }: { params: { slug: string } }) {
  const { isEnabled } = await draftMode();
  return buscarPost(params.slug, { rascunho: isEnabled });
}
```

`draftMode().isEnabled` funciona no loader, em `generateMetadata`, em Server
Components, nos route handlers e no proxy. Ler não deixa a página dinâmica.

## O que o Rust garante

- O cookie `rr_draft` é **assinado pelo Rust** (HMAC-SHA256, com uma chave
  derivada do `OXACT_SECRET`, diferente da das sessões), `HttpOnly`,
  `SameSite=Lax`, `Secure` como as sessões, e vale por um dia. O JS só pede
  "ligar" ou "desligar"; o valor nunca vem dele, e o token não chega ao JS.
- Com o cookie válido, a requisição **não lê nem grava** o ISR, as páginas do
  SSG nem o `<Cached>`, em nenhuma camada (memória, Redis ou disco), e
  `cache.wrap` calcula na hora. `cache.get`/`lookup` não acham nada,
  `cache.set`/`delete` não gravam, e `revalidateTag`/`revalidatePath` são
  ignorados (com um aviso no log): o preview nunca invalida o publicado nem
  publica invalidação para as outras réplicas. Uma server action continua
  invalidando normalmente. A resposta sai com
  `Cache-Control: private, no-store`: nenhuma CDN guarda.
- O JS fica sabendo do preview por um header que só o Rust põe
  (`x-oxact-draft`); o mesmo header vindo do navegador é descartado, e um
  cookie forjado ou expirado vale como "sem preview".
- O teste `tests/smoke/fase15d.mjs` confere que o primeiro acesso de uma URL em
  preview não deixa nada no cache: o acesso público seguinte é `MISS` e
  mostra a versão publicada.

## Diferenças para o Next

| Next | oxact |
|---|---|
| `draftMode()` de `next/headers` | `draftMode()` de `@oxact/server/headers` |
| cookie `__prerender_bypass` | `rr_draft`, assinado pelo Rust |
| `SameSite=None` (para o iframe do CMS) | `SameSite=Lax`; preview dentro de iframe de outro domínio não leva o cookie |
| `enable()` em Server Actions | só em route handlers e no proxy |
