# Guia do oxact

1. [Primeiros passos](primeiros-passos.md)
2. [Rotas e páginas](rotas.md)
   - [Server Components (`rsc: true`)](rsc.md)
   - [Rotas paralelas e interceptadas (`@slot`, `(.)`)](rotas-paralelas.md)
   - [Internacionalização (i18n)](i18n.md)
3. [Route handlers (`route.ts`)](route-handlers.md)
4. [Proxy (`app/proxy.ts`)](proxy.md)
5. [Metadata, sitemap e robots](metadata.md)
6. [Dados: loaders e banco](dados.md)
7. [Server actions e segurança](actions-e-seguranca.md)
8. [Cache e ISR](cache-e-isr.md)
   - [Draft mode (preview)](draft-mode.md)
   - [PPR: shell do cache, buracos por requisição, e aquecimento](ppr.md)
   - [`"use cache"`](use-cache.md)
9. [Cache distribuído (Redis) e ISR persistente (disco)](cache-distribuido.md)
10. [`after()`: trabalho depois da resposta](after.md)
11. [Observabilidade: OpenTelemetry e log de acesso](observabilidade.md)
12. [Deploy](deploy.md)
13. [Configuração e `oxact.config.ts`](configuracao.md)
14. [Imagens](imagens.md)
15. [Fontes](fontes.md)
16. [Só o necessário: JS, CSS, scripts e orçamento por rota](so-o-necessario.md)
17. [Formulários e upload](formularios-e-upload.md)
18. [Páginas estáticas (SSG) e `build --static`](ssg.md)
19. [Agentes e MCP](agentes-e-mcp.md)
20. [WebSocket](websocket.md)
21. [Cron (tarefas agendadas)](cron.md)
22. [Migrar do Next.js](migrar-do-next.md): o codemod `oxact migrate` e a camada `next/*`

Veja também: [compatibilidade](../COMPATIBILITY.md) · [benchmarks](../BENCHMARKS.md) ·
[arquitetura](../ARCHITECTURE.md).
