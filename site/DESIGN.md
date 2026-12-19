# Oxact · identidade visual

A busca partiu de três critérios. O nome deveria ser curto, funcionar em português e inglês e lembrar as duas partes do projeto. **Ox** vem de *oxide*, o óxido ligado à ferrugem e ao nome Rust. **Act** retoma o fim de React. A proximidade sonora com *exact* sugere uma entrega precisa ao navegador.

## O recorte

Desenhamos um O de 64 unidades, com diâmetro externo de 60, abertura interna de 32 e uma peça separada no quadrante superior direito. Um corte oblíquo e outro horizontal deixam o recorte reconhecível mesmo em uma cor. O desenho das letras retoma o peso do anel e o corte do x. Na demonstração, a peça representa o JavaScript de hidratação. Ela se afasta na leitura e se encaixa quando há interação. Os bytes vêm da tabela SSR de 300 linhas, não do peso desta home.

- Use `assets/oxact-wordmark-dark.svg` em fundo escuro e `-light.svg` em fundo claro. As letras são vetores. Mantenha a proporção e pelo menos um quarto da altura como margem livre.
- Abaixo de 84 px de largura, use apenas `oxact-symbol-*.svg`. O favicon `oxact-icon.svg` tem base própria. As variantes `-mono.svg` usam `currentColor` quando inseridas no HTML.
- Reserve volume e brilho para a ilustração da abertura. Não preencha os cortes, deforme as letras nem use o objeto tridimensional como ícone.

## Cor, texto e movimento

| Uso | Escuro | Claro | Contraste escuro / claro |
|---|---|---|---|
| Fundo | `#0C0E1B` | `#F9FAFF` | — |
| Texto principal | `#F7F8FF` | `#101225` | 18,12 / 17,75 |
| Texto secundário | `#BDC3DC` | `#454E6A` | 10,97 / 7,90 |
| Links | `#FF986F` | `#A62E08` | 9,11 / 6,68 |
| Botão principal | `#FF8257` | `#BC380C` | 7,56 / 5,66 |

O azul-tinta mantém a leitura dos guias e dá contraste ao laranja de óxido. O violeta marca contexto técnico. As razões usam luminância relativa das cores sólidas em `assets/tema.css`. Nos botões o texto é azul-tinta ou branco, respectivamente. Inter dá hierarquia aos títulos e ao texto. JetBrains Mono distingue valores e código. As duas fontes são locais.

A entrada da home dura 2,4 segundos e acontece uma vez. O seletor funciona por toque, clique, Tab e Enter ou Espaço. Texto e estado selecionado comunicam a mudança sem depender da cor. Com `prefers-reduced-motion: reduce`, os estados mudam imediatamente. Os vídeos só começam por ação da pessoa e têm legendas em seu idioma.
