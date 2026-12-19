// Tabela de compatibilidade `next/*` → oxact.
//
// Uma fonte só para três consumidores:
// - o plugin do Vite (`@oxact/next/vite`), que resolve os imports `next/*`
//   e falha o build, com sugestão, no que não é suportado;
// - o codemod (`@oxact/migrate`), que reescreve os imports: para a API
//   nativa quando ela existe (`native`), senão para a camada `@oxact/next`;
// - a documentação (a tabela do guia de migração sai daqui).
//
// Status: `ok` = compatível (mesma API e mesmo comportamento); `diff` =
// compatível com diferenças (documentadas em `note`); `no` = não suportado.

export type Status = "ok" | "diff" | "no";

export interface ApiInfo {
  status: Status;
  /** API nativa equivalente: o codemod troca o import por ela. */
  native?: { module: string; name: string };
  /** Só tipo (some no build). */
  type?: boolean;
  /** Diferença, ou o que usar no lugar (pt). */
  note?: string;
  /** O mesmo, em inglês (site). */
  noteEn?: string;
}

export interface ModuleInfo {
  /** Situação do módulo como um todo. */
  status: Status;
  /** Módulo da camada de compatibilidade (ausente: não suportado). */
  compat?: string;
  note?: string;
  noteEn?: string;
  /** `import X from "next/..."`. */
  default?: ApiInfo;
  named: Record<string, ApiInfo>;
  /** Qualquer nome é aceito com esta regra (`next/font/google`: um export por família). */
  anyName?: ApiInfo;
}

const CLIENT = "@oxact/client";
const HEADERS = "@oxact/server/headers";

const ok = (native?: ApiInfo["native"], note?: string, noteEn?: string): ApiInfo => ({ status: "ok", native, note, noteEn });
const diff = (note: string, noteEn: string, native?: ApiInfo["native"]): ApiInfo => ({ status: "diff", native, note, noteEn });
const no = (note: string, noteEn: string): ApiInfo => ({ status: "no", note, noteEn });
const type = (native?: ApiInfo["native"], note?: string, noteEn?: string): ApiInfo => ({
  status: native || !note ? "ok" : "diff",
  native,
  type: true,
  note,
  noteEn,
});

const PAGES_ROUTER = no(
  "Pages Router não é suportado: migre a página para `app/` (App Router).",
  "The Pages Router is not supported: move the page to `app/` (App Router).",
);

export const NEXT_MODULES: Record<string, ModuleInfo> = {
  next: {
    status: "diff",
    compat: "@oxact/next",
    note: "Só os tipos de metadata.",
    noteEn: "Metadata types only.",
    default: no("Servidor próprio do Next (`next()`): use `oxact start` ou o executável do `build --binary`.", "Next's custom server (`next()`): use `oxact start` or the `build --binary` executable."),
    named: {
      Metadata: type({ module: CLIENT, name: "Metadata" }),
      Viewport: type({ module: CLIENT, name: "Viewport" }),
      ResolvingMetadata: type(undefined, "`Promise<ResolvedMetadata>`: o pai chega já resolvido.", "`Promise<ResolvedMetadata>`: the parent arrives already resolved."),
      ResolvingViewport: type(undefined, "Como `ResolvingMetadata`.", "Same as `ResolvingMetadata`."),
      MetadataRoute: type(undefined, "`Sitemap`, `Robots` e `Manifest`, com os campos que o oxact gera.", "`Sitemap`, `Robots` and `Manifest`, with the fields oxact renders."),
      NextConfig: type(undefined, "Só no `next.config`, que vira `oxact.config.ts`.", "Only in `next.config`, which becomes `oxact.config.ts`."),
      NextPage: { ...PAGES_ROUTER, type: true },
      GetServerSideProps: { ...PAGES_ROUTER, type: true },
      GetStaticProps: { ...PAGES_ROUTER, type: true },
      GetStaticPaths: { ...PAGES_ROUTER, type: true },
      NextApiRequest: { ...no("API routes de `pages/api`: use um route handler (`app/.../route.ts`).", "`pages/api` routes: use a route handler (`app/.../route.ts`)."), type: true },
      NextApiResponse: { ...no("API routes de `pages/api`: use um route handler (`app/.../route.ts`).", "`pages/api` routes: use a route handler (`app/.../route.ts`)."), type: true },
    },
  },

  "next/link": {
    status: "diff",
    compat: "@oxact/next/link",
    default: diff(
      "`href` aceita objeto (`{ pathname, query, hash }`) e vai como está escrito (como no App Router); `locale` põe o prefixo do i18n; `scroll`, `passHref` e `shallow` são aceitos e ignorados; `legacyBehavior` passa `href` e `onClick` ao filho; `prefetch={null}` ou `\"auto\"` = prefetch ao passar o mouse (não na viewport).",
      "`href` accepts an object (`{ pathname, query, hash }`) and is used as written (as in the App Router); `locale` adds the i18n prefix; `scroll`, `passHref` and `shallow` are accepted and ignored; `legacyBehavior` passes `href` and `onClick` to the child; `prefetch={null}` or `\"auto\"` = prefetch on hover (not on viewport).",
    ),
    named: {
      useLinkStatus: diff("`pending` é sempre `false`: a navegação do oxact não expõe o estado por link.", "`pending` is always `false`: oxact's navigation does not expose per-link state."),
      LinkProps: type(undefined, "Props do `Link` da camada de compatibilidade.", "Props of the compatibility `Link`."),
    },
  },

  "next/navigation": {
    status: "diff",
    compat: "@oxact/next/navigation",
    named: {
      useRouter: diff(
        "`push`/`replace` aceitam e ignoram `{ scroll }`; `forward()` usa o histórico do navegador; `prefetch` carrega os módulos e os dados da rota.",
        "`push`/`replace` accept and ignore `{ scroll }`; `forward()` uses the browser history; `prefetch` loads the route's modules and data.",
      ),
      usePathname: ok({ module: CLIENT, name: "usePathname" }),
      useSearchParams: ok({ module: CLIENT, name: "useSearchParams" }, "Devolve um `URLSearchParams` (que é um superconjunto do `ReadonlyURLSearchParams`).", "Returns a `URLSearchParams` (a superset of `ReadonlyURLSearchParams`)."),
      useParams: ok({ module: CLIENT, name: "useParams" }),
      notFound: ok({ module: CLIENT, name: "notFound" }),
      forbidden: ok({ module: CLIENT, name: "forbidden" }, "Com `app/forbidden.tsx` (403). Sem a flag `authInterrupts`: já vem ligado.", "With `app/forbidden.tsx` (403). No `authInterrupts` flag needed."),
      unauthorized: ok({ module: CLIENT, name: "unauthorized" }, "Com `app/unauthorized.tsx` (401).", "With `app/unauthorized.tsx` (401)."),
      redirect: diff("307 no servidor e `replace` no cliente; o segundo argumento (`RedirectType`) é ignorado.", "307 on the server and `replace` on the client; the second argument (`RedirectType`) is ignored."),
      permanentRedirect: diff("308 no servidor; no cliente, `replace`.", "308 on the server; `replace` on the client."),
      RedirectType: diff("`push` e `replace`, aceitos e ignorados por `redirect()`.", "`push` and `replace`, accepted and ignored by `redirect()`."),
      ReadonlyURLSearchParams: diff("É o `URLSearchParams` do navegador.", "It is the browser's `URLSearchParams`."),
      useSelectedLayoutSegment: diff(
        "Sem argumento, o primeiro segmento do caminho (como no layout raiz); com o nome de um slot, o da URL que o slot mostra (`null` no `default.tsx`). Segmentos de URL, não de pasta: grupos `(x)` e `(.)` não aparecem. No modo RSC, o slot não é considerado.",
        "Without an argument, the first segment of the pathname (as in the root layout); with a slot name, the one of the URL that slot shows (`null` on `default.tsx`). URL segments, not folder names: `(x)` groups and `(.)` do not show up. In RSC mode, slots are not considered.",
      ),
      useSelectedLayoutSegments: diff(
        "Como `useSelectedLayoutSegment`, com todos os segmentos (`[]` com o slot no `default.tsx`).",
        "Like `useSelectedLayoutSegment`, with every segment (`[]` with the slot on `default.tsx`).",
      ),
      unstable_rethrow: diff("Relança `notFound()`, `redirect()`, `forbidden()` e `unauthorized()`.", "Rethrows `notFound()`, `redirect()`, `forbidden()` and `unauthorized()`."),
      useServerInsertedHTML: no(
        "Não há como injetar HTML no stream do SSR. CSS-in-JS em runtime (styled-components, Emotion) não é suportado: use CSS Modules, Tailwind ou um CSS-in-JS que extrai no build (vanilla-extract, Panda).",
        "There is no way to inject HTML into the SSR stream. Runtime CSS-in-JS (styled-components, Emotion) is not supported: use CSS Modules, Tailwind or a build-time CSS-in-JS (vanilla-extract, Panda).",
      ),
    },
  },

  "next/headers": {
    status: "ok",
    compat: "@oxact/next/headers",
    named: {
      headers: ok({ module: HEADERS, name: "headers" }, "No componente, só durante o SSR; quem lê fica fora do ISR.", "In components, only during SSR; whoever reads it is excluded from ISR."),
      cookies: diff(
        "`set`/`delete` só em route handlers e no proxy (no Next, também em Server Actions). O cookie de sessão do oxact não aparece.",
        "`set`/`delete` only in route handlers and the proxy (Next also allows Server Actions). oxact's session cookie is never visible.",
        { module: HEADERS, name: "cookies" },
      ),
      draftMode: ok(
        { module: HEADERS, name: "draftMode" },
        "Cookie assinado pelo Rust; tira a requisição do ISR, do SSG e do `<Cached>`. `enable()`/`disable()` em route handlers e no proxy.",
        "Cookie signed by Rust; the request skips ISR, SSG and `<Cached>`. `enable()`/`disable()` in route handlers and the proxy.",
      ),
    },
  },

  "next/image": {
    status: "diff",
    compat: "@oxact/next/image",
    default: diff(
      "Otimizador em Rust (`/_oxact/image`, AVIF/WebP). `preload` = `priority`; `loader` gera o `src` e desliga o otimizador; `onLoadingComplete` vira `onLoad`; `layout`/`objectFit` legados são traduzidos. SVG e AVIF de entrada saem como estão.",
      "Rust optimizer (`/_oxact/image`, AVIF/WebP). `preload` = `priority`; `loader` builds the `src` and skips the optimizer; `onLoadingComplete` becomes `onLoad`; legacy `layout`/`objectFit` are translated. SVG and AVIF inputs are served as-is.",
    ),
    named: {
      getImageProps: diff("Mesmo resultado do `<Image>` (props do `<img>` e o preload).", "Same output as `<Image>` (the `<img>` props and the preload)."),
      ImageProps: type(undefined, "Props do `Image` da camada de compatibilidade.", "Props of the compatibility `Image`."),
      StaticImageData: type({ module: "@oxact/client/image", name: "StaticImageData" }),
      ImageLoader: type(undefined, "`({ src, width, quality }) => string`.", "`({ src, width, quality }) => string`."),
    },
  },

  "next/legacy/image": {
    status: "no",
    note: "Use `next/image` (o `<Image>` atual); `layout` e `objectFit` são traduzidos por ele.",
    noteEn: "Use `next/image` (the current `<Image>`); it translates `layout` and `objectFit`.",
    named: {},
  },

  "next/script": {
    status: "diff",
    compat: "@oxact/next/script",
    default: diff(
      "`src` e script inline (`children` ou `dangerouslySetInnerHTML`), com o nonce da CSP. `worker` (Partytown) vira `lazyOnload`. Inline com `beforeInteractive` roda na leitura do HTML.",
      "`src` and inline scripts (`children` or `dangerouslySetInnerHTML`), with the CSP nonce. `worker` (Partytown) becomes `lazyOnload`. Inline `beforeInteractive` runs while the HTML is parsed.",
    ),
    named: {
      ScriptProps: type(undefined, "Props do `Script` da camada de compatibilidade.", "Props of the compatibility `Script`."),
    },
  },

  "next/form": {
    status: "ok",
    compat: "@oxact/next/form",
    default: ok({ module: CLIENT, name: "Form" }, "GET com navegação no cliente e prefetch; com uma server action, funciona sem JS.", "GET with client navigation and prefetch; with a server action, it works without JS."),
    named: {
      FormProps: type({ module: CLIENT, name: "FormProps" }),
    },
  },

  "next/font/google": {
    status: "diff",
    compat: "@oxact/next/font/google",
    note: "Cada família vira `googleFont(\"Família\", {...})` no build (baixada no build, servida do próprio domínio).",
    noteEn: "Each family becomes `googleFont(\"Family\", {...})` at build time (downloaded at build, served from your own domain).",
    named: {},
    anyName: diff(
      "Convertida no build para `googleFont`: `weight` → `weights`, `style` → `styles`; `axes` é ignorado (a fonte variável vem inteira). As opções precisam ser literais.",
      "Converted at build time to `googleFont`: `weight` → `weights`, `style` → `styles`; `axes` is ignored (the whole variable font is used). Options must be literals.",
    ),
  },

  "next/font/local": {
    status: "diff",
    compat: "@oxact/next/font/local",
    default: diff(
      "Convertida no build para `localFont`; `declarations` é ignorado. As opções precisam ser literais.",
      "Converted at build time to `localFont`; `declarations` is ignored. Options must be literals.",
    ),
    named: {},
  },

  "next/server": {
    status: "diff",
    compat: "@oxact/next/server",
    named: {
      NextRequest: diff(
        "Um `Request` com `nextUrl` e `cookies` (o proxy já recebe assim; nos route handlers os dois são calculados sob demanda). Sem `geo` e `ip`.",
        "A `Request` with `nextUrl` and `cookies` (the proxy already gets one; in route handlers both are computed on demand). No `geo` or `ip`.",
      ),
      NextResponse: diff(
        "`next`, `rewrite`, `redirect` e `json` sobre `Response`; `response.cookies.set()` vira `Set-Cookie` validado pelo Rust. `rewrite` só para dentro do app.",
        "`next`, `rewrite`, `redirect` and `json` on top of `Response`; `response.cookies.set()` becomes a `Set-Cookie` validated by Rust. `rewrite` only within the app.",
      ),
      after: ok(
        { module: "@oxact/server/after", name: "after" },
        "Roda depois do último byte da resposta, com prazo próprio; não deixa a página dinâmica.",
        "Runs after the last byte of the response, with its own deadline; it does not make the page dynamic.",
      ),
      connection: ok({ module: HEADERS, name: "connection" }),
      userAgent: no("Leia `(await headers()).get(\"user-agent\")` e use um parser (ex.: `ua-parser-js`).", "Read `(await headers()).get(\"user-agent\")` and use a parser (e.g. `ua-parser-js`)."),
      userAgentFromString: no("Use um parser de user agent (ex.: `ua-parser-js`).", "Use a user agent parser (e.g. `ua-parser-js`)."),
      NextFetchEvent: no("O proxy recebe só o `request`; para trabalho depois da resposta, `after()`.", "The proxy receives only the `request`; for work after the response, use `after()`."),
      ImageResponse: no("Imagens OG geradas não são suportadas (ver `next/og`).", "Generated OG images are not supported (see `next/og`)."),
      NextMiddleware: type(undefined, "`(request: NextRequest) => Response | undefined`.", "`(request: NextRequest) => Response | undefined`."),
      NextProxy: type(undefined, "`(request: NextRequest) => Response | undefined`.", "`(request: NextRequest) => Response | undefined`."),
      MiddlewareConfig: type(undefined, "`{ matcher }`.", "`{ matcher }`."),
      ProxyConfig: type({ module: "@oxact/server/proxy", name: "ProxyConfig" }),
    },
  },

  "next/cache": {
    status: "diff",
    compat: "@oxact/next/cache",
    named: {
      revalidateTag: diff("O segundo argumento (perfil do `cacheLife`) é ignorado: invalida na hora.", "The second argument (`cacheLife` profile) is ignored: it invalidates immediately."),
      revalidatePath: diff("Invalida as páginas ISR do caminho; `type: \"layout\"` também invalida as filhas.", "Invalidates the path's ISR pages; `type: \"layout\"` also invalidates the children."),
      updateTag: diff("Igual a `revalidateTag`: a próxima leitura já busca de novo.", "Same as `revalidateTag`: the next read fetches again."),
      refresh: diff("Sem efeito: o oxact já recarrega os dados da rota depois de toda action.", "No-op: oxact already reloads the route data after every action."),
      unstable_cache: diff(
        "Vira `cache.wrap` (cache em Rust, compartilhado pelos isolates). Os argumentos entram na chave (precisam ser JSON); `revalidate: false` = 1 ano.",
        "Becomes `cache.wrap` (Rust cache, shared by the isolates). Arguments are part of the key (they must be JSON); `revalidate: false` = 1 year.",
      ),
      unstable_noStore: diff("Igual a `connection()`: a página sai do ISR.", "Same as `connection()`: the page leaves ISR."),
      cacheLife: ok(
        { module: "@oxact/server/cache", name: "cacheLife" },
        "Dentro de `\"use cache\"` (nativo): os mesmos perfis do Next 16, ou `{ revalidate, expire }`.",
        "Inside `\"use cache\"` (native): the same profiles as Next 16, or `{ revalidate, expire }`.",
      ),
      cacheTag: ok({ module: "@oxact/server/cache", name: "cacheTag" }, "Dentro de `\"use cache\"` (nativo).", "Inside `\"use cache\"` (native)."),
      unstable_cacheLife: ok({ module: "@oxact/server/cache", name: "cacheLife" }, "O `cacheLife` nativo.", "The native `cacheLife`."),
      unstable_cacheTag: ok({ module: "@oxact/server/cache", name: "cacheTag" }, "O `cacheTag` nativo.", "The native `cacheTag`."),
      unstable_expirePath: diff("Igual a `revalidatePath`.", "Same as `revalidatePath`."),
      unstable_expireTag: diff("Igual a `revalidateTag`.", "Same as `revalidateTag`."),
    },
  },

  "next/dynamic": {
    status: "diff",
    compat: "@oxact/next/dynamic",
    default: diff(
      "`React.lazy` + `Suspense`, com `loading`; `ssr: false` renderiza o `loading` no servidor e o componente só no navegador. Sem pré-carga dos chunks no HTML.",
      "`React.lazy` + `Suspense`, with `loading`; `ssr: false` renders `loading` on the server and the component only in the browser. Chunks are not preloaded in the HTML.",
    ),
    named: {},
  },

  "next/web-vitals": {
    status: "ok",
    compat: "@oxact/next/web-vitals",
    named: {
      useReportWebVitals: ok({ module: CLIENT, name: "useReportWebVitals" }, "LCP, INP, CLS, FCP e TTFB.", "LCP, INP, CLS, FCP and TTFB."),
    },
  },

  "next/og": {
    status: "no",
    note: "Imagens OG geradas (`ImageResponse`, `opengraph-image.tsx`) não são suportadas: o oxact não leva satori/resvg no processo. Gere a imagem no build (um script) e sirva de `public/`, ou aponte `openGraph.images` para um serviço.",
    noteEn: "Generated OG images (`ImageResponse`, `opengraph-image.tsx`) are not supported: oxact does not ship satori/resvg in the process. Render the image at build time (a script) and serve it from `public/`, or point `openGraph.images` at a service.",
    named: {},
  },

  "next/head": { status: "no", note: "Pages Router: use `metadata`/`generateMetadata` (ou `<title>` e `<meta>` direto no componente, React 19).", noteEn: "Pages Router: use `metadata`/`generateMetadata` (or `<title>` and `<meta>` directly in the component, React 19).", named: {} },
  "next/router": { status: "no", note: "Pages Router: use `useRouter`/`usePathname`/`useSearchParams` de `next/navigation`.", noteEn: "Pages Router: use `useRouter`/`usePathname`/`useSearchParams` from `next/navigation`.", named: {} },
  "next/document": { status: "no", note: "Pages Router: o `<html>` fica no `app/layout.tsx`.", noteEn: "Pages Router: `<html>` lives in `app/layout.tsx`.", named: {} },
  "next/app": { status: "no", note: "Pages Router: o que é comum a todas as páginas fica no `app/layout.tsx`.", noteEn: "Pages Router: what all pages share goes in `app/layout.tsx`.", named: {} },
  "next/error": { status: "no", note: "Pages Router: use `error.tsx`, `not-found.tsx` e `notFound()`.", noteEn: "Pages Router: use `error.tsx`, `not-found.tsx` and `notFound()`.", named: {} },
  "next/amp": { status: "no", note: "AMP saiu do Next 16 e não existe no oxact.", noteEn: "AMP was removed in Next 16 and does not exist in oxact.", named: {} },
  "next/config": { status: "no", note: "`publicRuntimeConfig`/`serverRuntimeConfig` não existem: use `env` do `nextCompat()` (fica no build) ou leia no loader.", noteEn: "`publicRuntimeConfig`/`serverRuntimeConfig` do not exist: use `nextCompat()`'s `env` (inlined at build) or read it in a loader.", named: {} },
  "next/constants": { status: "no", note: "Só servia ao `next.config`, que vira `oxact.config.ts`.", noteEn: "Only used by `next.config`, which becomes `oxact.config.ts`.", named: {} },
  "next/jest": { status: "no", note: "Use o Vitest (o app já é Vite).", noteEn: "Use Vitest (the app is already Vite).", named: {} },
};

/** Apelidos antigos: `@next/font/google` é o `next/font/google` de antes do 13.2. */
export const MODULE_ALIASES: Record<string, string> = {
  "@next/font/google": "next/font/google",
  "@next/font/local": "next/font/local",
  "next/link.js": "next/link",
  "next/image.js": "next/image",
  "next/navigation.js": "next/navigation",
  "next/headers.js": "next/headers",
  "next/server.js": "next/server",
  "next/script.js": "next/script",
  "next/dynamic.js": "next/dynamic",
};

/** É um import do Next (`next`, `next/...` ou `@next/font/...`)? */
export function isNextModule(source: string): boolean {
  return source === "next" || source.startsWith("next/") || source.startsWith("@next/font/");
}

/** Nome canônico do módulo, ou `undefined` se não está na tabela. */
export function moduleInfo(source: string): { name: string; info: ModuleInfo } | undefined {
  const name = MODULE_ALIASES[source] ?? source;
  const info = NEXT_MODULES[name];
  return info ? { name, info } : undefined;
}

/** Regra de um nome importado (`"default"` para o import padrão). */
export function apiInfo(module: ModuleInfo, name: string): ApiInfo | undefined {
  if (name === "default") return module.default;
  return module.named[name] ?? module.anyName;
}

/** Mensagem de erro para um módulo ou nome não suportado. */
export function unsupportedMessage(source: string, name?: string): string {
  const found = moduleInfo(source);
  if (!found) {
    return `${source}: módulo do Next não suportado pelo oxact. Veja a tabela em docs/guia/migrar-do-next.md.`;
  }
  if (name === undefined || found.info.status === "no") {
    return `${source} não é suportado no oxact. ${found.info.note ?? ""}`.trim();
  }
  const api = apiInfo(found.info, name);
  const label = name === "default" ? `o import padrão de ${source}` : `${name} (de ${source})`;
  if (!api) return `${label} não existe na camada de compatibilidade do oxact.`;
  return `${label} não é suportado no oxact. ${api.note ?? ""}`.trim();
}
