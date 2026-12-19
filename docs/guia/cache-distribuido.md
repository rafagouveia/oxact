# Cache distribuído e ISR persistente

O cache compartilhado (`cache.get/set/wrap`, as tags e as páginas ISR) mora na
memória do processo. Com um **store** atrás dela, ele passa a valer entre
réplicas (Redis) ou a sobreviver a um restart (disco). A memória continua na
frente (L1): um HIT nunca sai do processo.

| `cache.store` | L2 | Para quê |
|---|---|---|
| `memory` (padrão) | nenhum | uma instância; o cache some no restart |
| `redis` | Redis ou Valkey | várias réplicas atrás de um balanceador |
| `disk` | arquivos numa pasta | uma instância que não pode começar fria |

## Configurar

```ts oxact.config.ts
export default defineConfig({
  cache: {
    store: "redis",
    redis: { url: "redis://cache:6379", prefix: "loja" },
    maxMemory: 256 * 1024 * 1024, // L1, por processo
  },
});
```

```ts oxact.config.ts
export default defineConfig({
  cache: { store: "disk", disk: { dir: "/var/lib/loja/cache", maxBytes: 2 * 1024 ** 3 } },
});
```

Flags e variáveis de ambiente vencem a config:

| Flag | Variável | Efeito |
|---|---|---|
| `--cache-store memory\|redis\|disk` | `OXACT_CACHE_STORE` | Escolhe o store |
| `--redis-url` | `REDIS_URL` | URL do Redis (`redis://`, `rediss://` com TLS). Sozinha, já liga o Redis |
| `--cache-dir` | `OXACT_CACHE_DIR` | Pasta do disco. Sozinha, já liga o disco |
| `--cache-max-memory` | `OXACT_CACHE_MAX_MEMORY` | Limite do L1 em bytes (padrão 256 MiB) |

Sem nada disso, é só memória, como antes. Com Redis configurado e fora do ar
no boot, o servidor não sobe (erro claro em até 10 s); depois do boot, uma
queda do Redis não derruba nada (ver abaixo).

## Como funciona

- **Escrita** (`cache.set`, ISR guardando uma página): vai para a memória na
  hora; uma fila única, em ordem, leva a cópia ao L2. O isolate nunca espera o
  Redis ou o disco.
- **Leitura síncrona** (`cache.get`): só a memória desta instância.
- **Leitura assíncrona** (`cache.wrap`, `cache.lookup`, ISR): memória; se
  faltar, o L2, que repõe a memória. É o que faz uma réplica nova servir HIT do
  que outra renderizou.
- **Invalidação** (`revalidateTag`, `revalidatePath`, `cache.delete`, e um
  `cache.set` de chave que já existia): local na hora; depois o L2; depois uma
  mensagem de pub/sub para as outras réplicas, que tiram a cópia da memória.
- **Rotas com ISR**: quando uma réplica vê pela primeira vez uma rota com
  `cache` no `page.server.ts`, ela avisa as outras (e o Redis guarda a lista).
  Assim a réplica B consulta o cache de uma rota que só A tinha renderizado.

```ts app/tarefas/actions.ts
"use server";
export const salvar = action({ input, policy: "authenticated" }, async (dados) => {
  await db.execute(sql`update tarefas …`);
  revalidateTag("tarefas"); // vale para todas as réplicas
});
```

### Versão do app

Páginas ISR e fragmentos `<Cached>` levam no L2 a identificação do build
(um hash do bundle de servidor e do entry do cliente). HTML de outro build
aponta para JS e CSS que já não existem, então é ignorado: depois de um
deploy, o disco descarta as páginas antigas no boot, e no Redis réplicas de
versões diferentes (deploy gradual) não servem as páginas umas das outras. As
rotas com ISR também são por build. Dados de `cache.set` valem entre builds.

### Modo RSC: HTML e Flight

No modo RSC a mesma página tem duas entradas no ISR, o HTML e o Flight da
navegação: a chave é a URL mais o tipo (o Flight fica em
`/_oxact/rsc/<caminho>`), com as mesmas tags e a mesma tag de caminho.
As duas vão ao store com o hash do build, voltam juntas do disco, e
`revalidateTag`/`revalidatePath` derrubam as duas, em todas as réplicas.

### SSG e o cache persistente

As páginas pré-renderizadas no build (`generateStaticParams`, SSG) entram no
ISR no boot, com esta precedência: uma página da mesma URL que voltou do disco
(do mesmo build) é mais nova e fica; senão entra a do build. A do build fica
só na memória daquela instância: no Redis, ela não sobrescreve o que outra
réplica já renderizou, e é regenerada normalmente quando vencer.

### Semântica: consistência eventual

- Quem chamou `revalidateTag` vê o efeito na hora (a memória local já foi
  limpa antes de a action responder).
- As outras réplicas veem depois que a mensagem chega: o L2 é atualizado
  primeiro e a mensagem sai em seguida, então quem relê já encontra o valor
  novo. Medido com Redis local (`crates/runtime/tests/redis_store.rs`):
  **~1,4 ms** entre o `revalidateTag` numa réplica e a cópia sumir da outra.
  Na rede, some a latência até o Redis (tipicamente 1 a 5 ms numa mesma zona).
- Não há ordem global entre réplicas: duas escritas da mesma chave em réplicas
  diferentes ao mesmo tempo terminam com a última que chegou ao Redis.
- Uma réplica que lê do L2 enquanto outra invalida pode repor um valor velho
  na própria memória; ele dura no máximo o TTL. Para dado que não pode ficar
  velho nem por um instante, não use cache.
- O ISR continua *stale-while-revalidate* por réplica: uma página velha é
  servida e cada réplica a regenera uma vez.

### Quando o Redis cai

A memória continua servindo. Leituras no L2 que falham pulam o Redis por 2 s
(uma falta não espera o timeout de 800 ms a cada requisição); escritas entram
numa fila limitada (16 mil) e, se ela encher, são descartadas com aviso no log
(um por 10 s). Invalidações perdidas durante a queda não chegam às outras
réplicas: as cópias delas vencem pelo TTL. O cliente (`fred`) reconecta
sozinho e assina o canal de novo.

### Chaves no Redis

Tudo sob o prefixo (`cache.redis.prefix`, padrão estável do protocolo v1): `<p>:e:<chave>`
(o registro, com `PX` igual ao TTL), `<p>:t:<tag>` (as chaves da tag),
`<p>:routes` (as rotas com ISR) e o canal `<p>:invalidate`. Vários apps no
mesmo Redis precisam de prefixos diferentes.

## ISR persistente (disco)

Com `store: "disk"`, cada entrada vira um arquivo na pasta (a página ISR com o
HTML e as variantes brotli e gzip já prontas):

- **Escrita atômica**: arquivo temporário e `rename`. Um restart no meio de
  uma escrita deixa o arquivo velho inteiro ou o novo inteiro; temporários que
  sobram são apagados no boot.
- **Boot**: a pasta é lida, o que venceu ou está corrompido é apagado e o
  resto volta para a memória, com a idade de antes (uma página que estava
  fresca continua fresca; uma velha é servida e regenerada). As rotas com ISR
  são reconhecidas na primeira requisição, sem renderizar.
- **TTL e tags**: valem como na memória. `revalidateTag` apaga os arquivos da
  tag, então a página invalidada não volta depois de um restart.
- **Espaço**: acima de `disk.maxBytes` (padrão 1 GiB), sai primeiro o que vence
  antes, até sobrar 10%.

Uma pasta é de **uma** instância. Para dividir entre réplicas, use o Redis.

## Rust

O L2 é a trait `CacheStore` (`crates/runtime/src/store`), com `DiskStore` e
`RedisStore` (feature `redis`, ligada no binário). `Cache::tiered(limite,
store)` monta memória + store; um store próprio (outro banco, S3) implementa
a trait na camada 2 (`native/`).
