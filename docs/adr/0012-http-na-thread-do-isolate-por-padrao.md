# ADR-0012: HTTP na thread do isolate por padrão, servido direto pelo hyper

- Status: Aceito
- Data: 2026-11-19
- Substitui: [ADR-0009](0009-onde-o-http-roda.md)

## Contexto

O ADR-0009 deixou o HTTP na thread do isolate só com até 2 CPUs: com 8, a
vazão era a mesma do servidor compartilhado e o p99 pior. Depois do ADR-0011
(render bem mais barato), medimos de novo com servidor e gerador em núcleos
separados, 8 threads:

| Cenário | Compartilhado | Na thread do isolate |
|---|---:|---:|
| Página leve | 93 mil | 99 mil |
| Página em cache (ISR) | 108 mil | 139 mil |
| Página pesada | 2,2 mil | 2,5 mil |
| Fragmento (`<Cached>`) | 22 mil | 26 mil |

O p99 ficou igual ou melhor em todos. A troca de thread custa caro: num núcleo,
o mesmo render feito de outra thread leva 47 µs em vez de 24 µs.

O caminho HTTP também foi medido sozinho, num núcleo e com 560 bytes de
resposta: hyper puro ~104 mil req/s; o `Router` do axum servido por
`axum::serve` ~90 mil (o `Router` em si ~1 µs, a detecção de HTTP/2 e o serviço
por conexão o resto).

## Decisão

1. `--http auto` (padrão) põe o HTTP na thread de cada isolate em qualquer
   número de CPUs. Com mais de um isolate, `SO_REUSEPORT` (Linux) divide as
   conexões; fora do Linux cai para o servidor compartilhado.
2. As conexões são servidas direto pelo hyper (HTTP/1). GET/HEAD de páginas e
   arquivos vão direto para o SSR ou para os arquivos em memória; o resto
   (actions, `/_oxact/data`) passa pelo `Router` do axum, com o IP do
   cliente em `ConnectInfo`.
3. Headers com prazo de 30 s (`header_read_timeout`), contra conexões que nunca
   mandam a requisição.
4. Uma página que termina na mesma rodada do JS (sem Suspense pendente) sai com
   `Content-Length` num corpo só; as outras continuam em streaming.
5. A consulta ao ISR começa por um conjunto concorrente (sem lock) das URLs que
   já pediram cache: as outras não tocam em lock nem alocam.

## Consequências

- Página leve, 8 threads: 99 mil → 121 mil req/s (mediana de 3 rodadas),
  somando o resto deste ciclo; ISR 114 mil → 130 mil ([BENCHMARKS.md](../BENCHMARKS.md)).
- Sem HTTP/2 em texto puro (h2c). Em produção o TLS (e o HTTP/2) termina no
  proxy, como o guia de deploy já pede.
- Continua valendo: JS síncrono longo atrasa o aceite de conexões daquela
  thread (o watchdog de CPU limita o pior caso). Uma requisição ainda vai a
  outro isolate se o local estiver mais ocupado.
- `--http shared` continua disponível.

## Alternativas descartadas

- **Manter o automático só até 2 CPUs** — perdia em todos os cenários com 8.
- **Trocar o axum inteiro** — as actions usam extratores e camadas dele; só o
  caminho quente precisava sair do `Router`.
