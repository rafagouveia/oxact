# ADR-0005: Performance como requisito verificável

- Status: Aceito
- Data: 2026-11-18

## Contexto

A premissa do projeto é performance: entregar tudo rápido, sem delay. Uma
premissa só é útil se puder ser medida e se uma regressão puder ser barrada.

## Decisão

- Toda meta de performance é um número, medido por um benchmark versionado no
  repositório.
- Os benchmarks rodam no CI; um PR que piora uma meta além da tolerância falha.
- Comparações com outros frameworks (Next.js, rari, Tuono) usam a mesma máquina,
  a mesma página e o mesmo documento HTML.

Métricas obrigatórias:

| Métrica | Meta inicial |
|---|---|
| HMR — edição até a tela (componente e action), p95 | < 100 ms |
| SSR — latência p50/p99 e throughput | a calibrar após a prova de conceito |
| Cold start de isolate a partir do snapshot | a calibrar após a prova de conceito |
| Memória por isolate | a calibrar após a prova de conceito |

## Consequências

- Otimizações são aceitas com base em medição, não em suposição.
- As metas "a calibrar" viram números fixos num novo ADR após a prova de conceito.

## Nota de implementação (2026-11-19)

Orçamentos ativos no CI: HMR p95 < 100 ms (`tests/smoke/hmr.mjs`) e SSR por
núcleo ≥ 1,5× o Next.js na mesma página (`BENCH_ASSERT=1 benchmarks/run.sh`).
O orçamento é relativo ao Next porque runners de CI variam de hardware.
