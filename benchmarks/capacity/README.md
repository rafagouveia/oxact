# Capacidade da tabela dinâmica

A página renderiza 300 linhas, 1.500 células, filtro local, ordenação e restauração. Use [Table.tsx](Table.tsx) e [layout.css](layout.css) sem alterações. Os dados são constantes do módulo. Essa carga mede a resposta HTML completa com React em produção. Não há JS de navegador durante a medição HTTP.

## Rodar o Oxact SSR

Linux com /proc, taskset, CPUs lógicas 2, 4 e 5 disponíveis, porta 18461 livre, Python 3.11+, Node 24 e dependências do workspace instaladas. Na raiz do repositório execute o bloco em Bash. Ele cria somente um app descartável, aproveita o target normal e grava o log e os dados na pasta indicada na saída.

```bash
set -euo pipefail
root=$PWD
cargo build --locked --release -j2 -p oxact-cli
dir=$(mktemp -d)
echo "$dir"
mkdir -p "$dir/rr/app"
cp benchmarks/oxact-app/{package.json,vite.config.ts} "$dir/rr/"
cp benchmarks/oxact-app/app/layout.tsx "$dir/rr/app/"
ln -s "$root/benchmarks/oxact-app/node_modules" "$dir/rr/node_modules"
cp benchmarks/capacity/Table.tsx "$dir/rr/"
cat > "$dir/rr/app/page.tsx" <<JS
import Table from "../Table";
export default function Page() {
  return <div data-render={Date.now()} suppressHydrationWarning><style>{'$(cat benchmarks/capacity/layout.css)'}</style><Table /></div>;
}
JS
"$root/target/release/oxact" build --app "$dir/rr"
(cd "$dir" && taskset -c 4,5 python3 "$root/benchmarks/capacity/run.py" rr rr --rounds 1 > rr.jsonl)
```

O executor também aceita `rexapp`, `jx` e `forge` com o caminho do app de produção já preparado. Em Rex Pages incorpore o componente em pages/index.tsx e exporte getServerSideProps com props vazias. Em RustJX desative static_html e defina host 127.0.0.1 e porta 18461 na configuração da aplicação. Forge requer o binário em ../Next.RS/target/release/forge a partir do app. Não use servidores existentes. O runner inicia e encerra cada grupo de processos. A trava impede duas execuções pelo mesmo arquivo. Faça preparação, compilação, validação e carga de um único alvo por vez.

## Ler o JSONL

- O exemplo faz uma repetição de validação. Para as três execuções por alvo retire `--rounds 1`. As sondas exigem HTTP 200, carimbo variável, 1.500 células e hash da tabela estável. Uma comparação entre apps também deve conferir o hash entre eles, a captura e as ações no navegador.
- Depois de 2 s de aquecimento a taxa comum é 10 req/s por 6 s. A fase fechada usa 1, 4, 16 e 32 requisições simultâneas por 3 s cada, interrompendo se a vazão crescer menos de 10% e o p95 mais de 50%. Não compare etapas em concorrências diferentes.
- A rampa aberta usa 50%, 75%, 90%, 100%, 115% e 130% das referências C32 indicadas em [run.py](run.py), no mínimo 11 req/s. Cada degrau dura até 3 s mais drenagem. A primeira perda de agenda na etapa, erro, menos de 95% concluído dentro da janela ou p99 acima de 250 ms impede o próximo degrau. O gerador limita a 96 em voo, 1.000 req/s e 4 s por requisição. A recuperação usa 10 req/s por 3 s, seguida de pausa de 1 s e sonda de integridade. Há guardas de memória para 768 MiB de RSS no grupo ou menos de 2 GiB disponíveis na máquina.
- p50, p95 e p99 em ms incluem atraso da agenda aberta. sentP99 inicia na chamada HTTP. lag99 mede atraso de envio. rps inclui drenagem. windowRps conta só as respostas concluídas dentro da janela. scheduled menos ok e errors indica o total não enviado, incluindo interrupção antecipada. O motivo cap indica que o gerador encontrou 96 pedidos em voo e parou de emitir. Isso não prova falha do servidor.
- rss é mediana amostral em MiB do grupo do servidor, pss e anon são leituras finais da etapa. cpuMs é o custo em ms por resposta bem-sucedida, medido em ticks. generatorPct é a CPU do cliente Node em porcentagem de um núcleo. As janelas curtas e o compartilhamento do host exigem relatar dispersão. O p99 de 60 amostras é o máximo. Use um ensaio longo em equipamento dedicado antes de definir capacidade de produção.

## Comparar Oxact SSR e Rex Pages

Com os dois apps de teste já compilados, execute o bloco em Bash a partir da raiz. Prepare cada app individualmente. Reserve uma pasta nova para os logs. Use um teste por vez, inclusive compilação e visitas no navegador.

```bash
set -euo pipefail
runner="$PWD/benchmarks/capacity/run.py"
rr=/caminho/absoluto/rr
rex=/caminho/absoluto/rexapp
out=$(mktemp -d)
echo "$out"
cd "$out"
for i in 1 2 3; do
  taskset -c 4,5 python3 "$runner" rr "$rr" --mode paired --rounds 1 > "rr-$i.jsonl"
  taskset -c 4,5 python3 "$runner" rexapp "$rex" --mode paired --rounds 1 > "rex-$i.jsonl"
done
```

O modo `paired` usa 3 s de aquecimento com quatro simultâneas, 3 s a 10 req/s, 6 s com quatro simultâneas e rampa de 300 a 800 req/s em passos de 100 por 3 s cada. A recuperação é igual à do teste clássico. O limite de p99 na rampa pareada é 120 ms. O modo `c4` segue a mesma sequência até a fase de concorrência e passa diretamente para a recuperação. O modo `fixed` aquece da mesma forma, mede 10 req/s, faz apenas 6 s a 400 req/s e mede a recuperação. Mantenha as séries históricas com o protocolo e os limites vigentes quando foram coletadas.

O gerador separa descartes por atraso de agenda acima de 10 ms (`lagDrops`), limite de simultâneas (`capDrops`) e o restante do plano cancelado (`unattempted`). A soma desses três campos, sucessos e erros deve igualar `scheduled`. O primeiro descarte por limite encerra os novos envios. Perdas de agenda acima de 1% também encerram os envios. A etapa termina depois de drenar os pedidos iniciados e aguardar o fim da janela programada. `late` e `drainMs` medem conclusões e tempo além da janela. `afterLastDispatchMs` mede até o último sucesso a partir do último envio, inclusive em interrupções precoces. `tail50` e `tail99` medem dos cabeçalhos até o fim do corpo.

Em Linux, confira o irmão SMT da CPU 2 em `/sys/devices/system/cpu/cpu2/topology/thread_siblings_list`. A coluna `cpu10Pct` acompanha a CPU 10 da máquina de referência. Em outra topologia ela pode não representar o mesmo núcleo físico. `otherPct` estima a ocupação da CPU 2 fora do grupo do servidor. Pequenos valores negativos ou acima de 100% podem ocorrer por arredondamento de ticks. `MHz` é a mediana amostral de cpuinfo_avg_freq, quando disponível. Compare `perSecond` com `timeline` na etapa fechada. As janelas dos dois relógios são aproximadas. Aumentar a concorrência não remove interferência do host.

Veja as [medições e limitações](../../docs/BENCHMARKS.md).
