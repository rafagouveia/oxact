# ADR-0009: Onde o HTTP roda — servidor compartilhado ou na thread do isolate

- Status: Substituído por [ADR-0012](0012-http-na-thread-do-isolate-por-padrao.md)
- Data: 2026-11-19

## Contexto

O servidor HTTP (axum/tokio) roda em threads próprias e repassa cada requisição
ao isolate por canal; os pedaços de HTML voltam pelo mesmo caminho. Medindo com
servidor e gerador de carga em núcleos separados:

- O framework em si é barato: sem React, o caminho JS→Rust faz ~106 mil req/s
  por isolate. O custo está na renderização do React e na troca de thread.
- Com o servidor preso a **1 CPU**, HTTP e JS disputam a mesma CPU e trocam de
  contexto duas vezes por requisição: a página leve cai para ~10 mil req/s.
- Com muitas CPUs, threads HTTP demais também custam: cada requisição acorda
  threads ociosas. Com 1 isolate, 1–2 threads fazem ~30% mais que 8 na página
  leve. Mas páginas em cache (ISR) e arquivos estáticos rodam só no HTTP: com
  1 thread, o cache cai de ~130 mil para ~35 mil req/s.

Também testamos "um servidor HTTP por isolate" (`SO_REUSEPORT`) com 8 isolates:
mesma vazão e p99 pior na página leve (7,5 ms × 4,9 ms), porque uma página
pesada trava o HTTP daquela thread.

## Decisão

1. **Modo compartilhado** (padrão com 3+ CPUs): threads HTTP = metade dos
   isolates, no mínimo 2.
2. **HTTP na thread do isolate** (padrão com até 2 CPUs): cada thread de isolate
   aceita as próprias conexões e renderiza no isolate local, sem troca de thread.
   Com mais de um isolate, `SO_REUSEPORT` (Linux) divide as conexões. Uma
   requisição ainda vai a outro isolate se o local estiver mais ocupado.
3. `--http auto|shared|isolates` (ou `OXACT_HTTP`) força um dos modos.

## Consequências

- 1 CPU (contêineres pequenos: Cloud Run, Fly): página leve +52%, pesada +27%.
- 2 CPUs: pesada +15%, leve +4%. Com 8, diferença pequena e p99 pior: por isso
  o automático só liga até 2 CPUs.
- No modo na thread do isolate, JS síncrono longo atrasa o aceite de conexões
  daquela thread (o watchdog de CPU continua limitando o pior caso).
- Fora do Linux, com mais de um isolate, o modo cai para o compartilhado.
