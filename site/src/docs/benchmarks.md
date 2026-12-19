---
titulo: Benchmarks
descricao: Cinco rodadas locais em 18 de dezembro de 2026. Separe renderização, limite de carga e bytes enviados ao navegador.
---

## Tabela interativa sem cache

A **rodada 2** comparou seis frameworks, com Oxact em dois modos. O SSR clássico e os Server Components usam protocolos de hidratação diferentes. Cada tabela mostra medianas de três execuções por alvo. Vazão mede respostas concluídas por segundo. O p99 indica a latência até o fim do HTML abaixo da qual ficaram 99% das respostas. RSS é a memória residente sob carga.

TABLE_SSR

TABLE_RSC

O Oxact SSR entregou mais respostas por segundo nessa carga. O Rex teve menor p99 e enviou 4.228 B a menos de JS. O Next.RS usou menos memória com menor vazão. No grupo RSC, os p99 do Oxact e do Rari ficaram próximos. Três repetições em uma máquina compartilhada não permitem generalizar a ordem.

### Método e reprodução

- Base Oxact `28ddc08` com as mudanças locais das duas primeiras rodadas. React 19.3.1, Next.js App Router dinâmico, Next.RS Forge e Rex Pages. Produção em Linux x86-64, Ryzen 7 5700X3D. Um servidor por vez na CPU lógica 2 e gerador nas CPUs 4 e 5. A afinidade não isolou o núcleo físico.
- Reutilize `benchmarks/capacity/Table.tsx` e `layout.css`. Os dados são constantes no módulo. Cada resposta percorre 300 linhas e traz um carimbo variável. Sem banco nem espera externa. Valide as 1.500 células, os links, a captura inicial, o filtro, a ordenação nos dois sentidos, o estado vazio e a limpeza no mesmo documento.
- Reinicie cada processo, estabilize por 3 s, faça 15 sondas, aqueça por 3 s e meça 8 s com 32 conexões locais e HTML sem compressão. Verifique erros e integridade. Some RSS do grupo a cada 200 ms. Páginas de memória compartilhadas podem entrar mais de uma vez.
- Em separado, use três visitas frias no Chromium. Aplique gzip nível 6 a cada JS externo inicial e some os bytes. HTML, scripts inline e Flight inline ficam fora dessa coluna. As interações locais não baixaram JS adicional. O ensaio de login, ações e SQLite foi [separado](migrar-do-next).
- `benchmarks/capacity/README.md` reproduz o protocolo de capacidade da rodada 3 no Oxact. Para repetir a rodada 2, use os parâmetros acima e adapte o ponto de entrada de cada framework. O resumo da home vem de `site/src/interactive.json`.

## Leitura, interação e ISR

Na **rodada 1**, a página de leitura não carregou JS executável em SSR e RSC. Na tabela interativa, o JS externo gzip caiu de 77.791 para 76.814 B em SSR e de 77.560 para 77.345 B em RSC. Na rodada 2 chegou a 76.104 e 77.368 B, respectivamente. O RSC ganhou 23 B após os ajustes de prefetch. O [orçamento do build](so-o-necessario) pode incluir grupos potenciais e usar Brotli.

Com ISR público e `revalidate: 600`, a rodada 2 observou 26.936 req/s em SSR e 26.207 em RSC. O carimbo ficou estável e o cabeçalho confirmou o cache. Esses acertos entregaram HTML pronto. Não houve comparação de caches entre frameworks. Mantenha respostas privadas fora desse cenário.

## Variação e decisão

- **Rodada 3.** Com quatro requisições simultâneas (C4), Oxact SSR teve 504 req/s (441–772) e Rex 637 (547–646). Com chegada fixa de 10 req/s, o p99 desde a agenda foi de 4,67 e 8,31 ms. São 60 pedidos por janela, portanto o p99 coincide com o máximo. O limite de 32 em voo do gerador restringiu a interpretação das rampas.
- **Rodada 4.** Com maior capacidade do gerador, ordem alternada e janelas C4 de 6 s, as medianas foram 715 e 606 req/s antes da otimização. A ocupação da CPU irmã variou junto com a vazão. Mudaram também o aquecimento e a ordem. Não foi possível isolar uma causa.
- **Rodada 5.** Em 12 pares alternados, a 400 req/s por 6 s, o p99 mediano sem filtro foi 5,045 ms no original e 5,194 ms com a cópia de HTML removida. Quatro referências do Rex deram 10,827 ms. Duas requisições agendadas foram descartadas pelo gerador. As 67.198 enviadas terminaram com sucesso.
- O filtro predefinido exigia, entre outros critérios, média de ocupação da CPU irmã de até 15%, pico de 30% e zero perdas. Passou um par a 400 req/s (4,956 e 4,967 ms), nenhum em C4 e nenhuma janela do Rex. Eram necessários seis pares por fase para avaliar a margem de 5%. A mudança de buffer segue em revisão. Não há evidência suficiente de ganho nem de regressão.
