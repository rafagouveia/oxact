# ADR-0002: Motor JS — V8 via `deno_core`

- Status: Aceito
- Data: 2026-11-18

## Contexto

O ADR-0001 exige um motor JS embutível em Rust, rápido para SSR de React num
servidor de longa duração e que dê ao host controle total sobre o que o JS acessa.

## Decisão

Usar **V8** através da crate **`deno_core`** (núcleo do Deno), com apenas as
extensões de Web API que o React precisa: `deno_web`, `deno_webidl`, `deno_url`
e `deno_console`. Não usar o `deno_runtime` completo.

Recursos usados:

- **ops `#[op2]`** — chamadas JS → Rust de custo baixo;
- **loader de módulos ES próprio** — o framework decide de onde os módulos vêm;
- **snapshot do V8** — React e runtime pré-carregados no build, isolates sobem
  em milissegundos;
- **pool de isolates** — um por núcleo (isolates são single-thread), com limite
  de heap e encerramento por timeout.

## Alternativas descartadas

- **Bun / JavaScriptCore** — o Bun é um runtime completo em Zig, não uma
  biblioteca; o JSC só tem API em C, sem crate Rust madura.
- **QuickJS (`rquickjs`)** — embutível e leve, mas sem JIT; SSR bem mais lento.
- **Boa** — Rust puro, porém lento e imaturo para React.
- **`deno_runtime` completo** — traz compatibilidade com Node e APIs que não
  usaremos; mais peso e mais superfície de ataque.

## Consequências

- A API do `deno_core` muda com frequência e precisa casar de versão com as
  extensões `deno_*`. Mitigação: versões fixadas juntas e todo uso isolado na
  crate `runtime`; o resto do framework nunca importa `deno_core` diretamente.
- Compilação do V8 é pesada; usar os binários pré-compilados da crate `v8`.

## Nota de implementação (2026-11-18)

Na versão fixada (`deno_web` 0.291), URL e console já fazem parte do
`deno_web`; não existem mais `deno_url` e `deno_console` separados. O
código de extensão do `deno_core` precisa ser ASCII puro.

## Nota de implementação (2026-11-19): snapshot

- O V8 aceita um modo por processo (criar snapshot **ou** usar isolates
  normais): o `oxact build` cria o snapshot num subprocesso.
- `globalThis.Deno` precisa existir no momento do snapshot; ele é removido
  logo depois de criar ou restaurar o isolate, antes de qualquer código do app.
- Objetos cppgc (ex.: o singleton `crypto`) não podem ser criados durante o
  snapshot: o `crypto` global é um getter preguiçoso.
- Código de nível de módulo não pode acessar banco, cache ou rede (o snapshot
  é gerado sem eles); as ops devolvem erro JS, nunca pânico.
- O `deno_core` não inclui os dados de ICU por padrão: `include_icu_data`
  ligado, e um cache de formatadores `Intl` (toLocaleString 30× mais rápido).
