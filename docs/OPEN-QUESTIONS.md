# Questões em aberto

Quando uma questão for decidida, ela vira (ou atualiza) um ADR e **sai daqui**.

| # | Questão | Opções | Proposta atual |
|---|---|---|---|
| Q1 | Actions nativas em Rust como complemento às actions TS? | (A) só TS · (A+B) TS por padrão + módulos nativos Rust importáveis no TS (`import { x } from "native:..."`) | A+B: B é a camada 2 do ADR-0006 e entra depois da v0 |
| Q3 | O que reaproveitar do dotReact? | ideias de políticas, ISR, idempotência | router próprio já feito; `.drx` descartado (páginas são `.tsx`) |
| Q7 | Biblioteca de schema | Zod 4 · Valibot · ambos via Standard Schema | Zod 4 |
| Q10 | Plataformas com binário pré-compilado na v0 | linux x64/arm64 · macOS arm64/x64 · Windows x64 | linux x64/arm64 + macOS arm64 |
| Q12 | Build sem Node (ADR-0010) vira o padrão? | manter Vite · nativo no build e Vite no dev · nativo em tudo | decidir depois do dev server e do Tailwind no nativo |

## Pendências técnicas da prova de conceito

Não são decisões em aberto, e sim lacunas conhecidas da primeira fatia:

- **Dev com um isolate só:** suficiente para uma pessoa; vários isolates exigiriam reavaliar a mudança em cada um.
- **Consulta de mudanças por requisição em dev:** um POST local ao Vite a cada SSR (~1 ms); trocar por push quando incomodar.
