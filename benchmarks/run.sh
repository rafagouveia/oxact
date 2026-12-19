#!/usr/bin/env bash
# Benchmark comparativo de SSR: oxact x Next.js x Vinext x React Router, com
# Node e Bun puros (só react-dom/server) como referência. Mesmas páginas, mesma
# máquina. O oxact roda nos dois modos: SSR padrão e Server Components
# (oxact-rsc, `rsc: true`), este comparável ao App Router do Next e do Vinext.
#
# Uso: benchmarks/run.sh [conexões] [segundos]
#   BENCH_ONLY="oxact next"  roda só esses alvos (oxact oxact-rsc next vinext
#                                react-router node bun)
#   BENCH_ASSERT=1               falha se o oxact ficar abaixo de 1,5x o Next por núcleo
#   BENCH_ROUNDS=3               rodadas intercaladas de todos os alvos; o relatório usa a
#                                mediana (menos sensível a outros programas na máquina)
#   BENCH_COMPRESSION=1          acrescenta os cenários com Accept-Encoding (brotli, zstd e
#                                gzip no HTML dinâmico; o KB/resp é o que trafega na rede) e o
#                                oxact com --compression off, para medir o custo de CPU
#   BENCH_OXACT=/caminho/oxact BENCH_LOADGEN=/caminho/loadgen
#                                usa esses binários em vez dos de target/release (ex.: com o
#                                target/ compartilhado por várias worktrees)
#   BENCH_PORT_BASE=3600         portas dos servidores (uma por alvo, a partir desta + 1)
#   BENCH_EXTRAS=1               depois do SSR, roda benchmarks/bytes.mjs (JS, CSS e imagem
#                                por rota), ppr.mjs e ws.mjs, e junta tudo no latest.json
#   BENCH_SERVER_CPUS=0-3,8-11 BENCH_LOAD_CPUS=4-7,12-15
#                                servidores e gerador de carga em núcleos separados (taskset);
#                                "todos os núcleos" passa a ser os de BENCH_SERVER_CPUS
#
# Resultado: benchmarks/results/latest.md e latest.json.
set -euo pipefail
# Num erro, mostra a linha e o comando (no CI a saída dos builds é escondida).
set -E
trap 'echo "erro na linha $LINENO: $BASH_COMMAND" >&2' ERR
# Cada servidor no próprio grupo de processos, para encerrar a árvore inteira
# (cluster do Node, vários processos do Bun).
set -m

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONNECTIONS="${1:-64}"
DURATION="${2:-10}"
SERVER_CPUS="${BENCH_SERVER_CPUS:-}"
LOAD_CPUS="${BENCH_LOAD_CPUS:-}"
pin() { # pin <lista de cpus> <comando...>
  local cpus="$1"; shift
  if [[ -n "$cpus" ]]; then exec taskset -c "$cpus" "$@"; else exec "$@"; fi
}
if [[ -n "$SERVER_CPUS" ]]; then
  WORKERS="$(taskset -c "$SERVER_CPUS" nproc)"
else
  WORKERS="$(nproc)"
fi
ONLY="${BENCH_ONLY:-oxact oxact-rsc next vinext react-router node bun}"
ROUNDS="${BENCH_ROUNDS:-1}"
RESULTS="$ROOT/benchmarks/results"
RAW="$RESULTS/raw.tsv"
B="$ROOT/benchmarks"
cd "$ROOT"

wants() { [[ " $ONLY " == *" $1 "* ]]; }
if wants bun && ! command -v bun >/dev/null; then
  echo "aviso: bun não encontrado; pulando as referências (node e bun)" >&2
  ONLY="${ONLY//node/}"; ONLY="${ONLY//bun/}"
fi

# Páginas de benchmarks/shared/ em cada app e a imagem da rota /imagem.
node "$B/shared/preparar.mjs"

# Roda sem poluir a saída; se falhar, mostra tudo o que o comando escreveu.
quiet() {
  local log
  log="$(mktemp)"
  if ! "$@" >"$log" 2>&1; then
    cat "$log" >&2
    rm -f "$log"
    echo "falhou: $*" >&2
    return 1
  fi
  rm -f "$log"
}

OXACT="${BENCH_OXACT:-$ROOT/target/release/oxact}"
LOAD="${BENCH_LOADGEN:-./target/release/oxact-loadgen}"
if [[ -z "${BENCH_OXACT:-}${BENCH_LOADGEN:-}" ]]; then
  echo "==> build: cargo"
  cargo build --release -q -p oxact-cli -p oxact-loadgen
fi
echo "==> build: dependências JS"
# Sem terminal (CI), a confirmação do download do pnpm pelo corepack aborta.
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
quiet corepack pnpm install --frozen-lockfile
export NEXT_TELEMETRY_DISABLED=1
echo "==> build: apps"
if wants oxact; then quiet "$OXACT" build --app "$B/oxact-app"; fi
if wants oxact-rsc; then quiet "$OXACT" build --app "$B/oxact-rsc-app"; fi
if wants next; then quiet bash -c "cd '$B/next-app' && corepack pnpm run build"; fi
if wants vinext; then quiet bash -c "cd '$B/vinext-app' && corepack pnpm run build"; fi
if wants react-router; then quiet bash -c "cd '$B/react-router-app' && corepack pnpm run build"; fi
if wants node; then
  quiet bash -c "cd '$B/baseline' && bun build node.tsx --target=node --define 'process.env.NODE_ENV=\"production\"' --outfile dist/node.mjs"
fi

export NODE_ENV=production
SERVER=""
STARTUP_MS=0

stop_server() {
  [[ -n "$SERVER" ]] || return 0
  kill -- "-$SERVER" 2>/dev/null || true
  wait "$SERVER" 2>/dev/null || true
  SERVER=""
}
trap stop_server EXIT

# start_server <porta> <pasta> <comando...>: sobe e mede o tempo até o 1º 200.
start_server() {
  local port="$1" dir="$2"
  shift 2
  local t0
  t0=$(date +%s%N)
  (cd "$dir" && PORT="$port" pin "$SERVER_CPUS" "$@") >/dev/null 2>&1 &
  SERVER=$!
  for _ in $(seq 1 3000); do
    if curl -fs -o /dev/null "http://127.0.0.1:$port/"; then
      STARTUP_MS=$(( ($(date +%s%N) - t0) / 1000000 ))
      return 0
    fi
    sleep 0.01
  done
  echo "não respondeu: $*" >&2
  return 1
}

# Memória residente somada de toda a árvore de processos do servidor, em MB.
tree_rss_mb() {
  ps -e -o pid=,ppid=,rss= | awk -v root="$1" '
    { parent[$1] = $2; rss[$1] = $3 }
    END {
      for (p in parent) {
        q = p
        while (q != root && (q in parent) && q != 0) q = parent[q]
        if (q == root) total += rss[p]
      }
      printf "%.0f", total / 1024
    }'
}

# measure <cenário> <framework> <processos> <porta> <caminho> [args do loadgen...]
measure() {
  local row
  row=$(cd "$ROOT" && pin "$LOAD_CPUS" $LOAD "http://127.0.0.1:$4$5" -c "$CONNECTIONS" -d "$DURATION" -l "$2" "${@:6}")
  echo "   $1: $row"
  # | rótulo | req/s | p50 | p99 | máx | KB | erros |
  echo "$row" | awk -F'|' -v s="$1" -v f="$2" -v w="$3" -v OFS='\t' \
    '{ gsub(/ /, ""); print "run", s, f, w, $3, $4, $5, $6, $7, $8 }' >> "$RAW"
}

# target <framework> <processos> <cenários> <pasta> <comando...>
PORT_NEXT="${BENCH_PORT_BASE:-4100}"
target() {
  local framework="$1" procs="$2" scenarios="$3" dir="$4"
  shift 4
  PORT_NEXT=$((PORT_NEXT + 1))
  local port=$PORT_NEXT
  echo "==> $framework · $procs processo(s)/isolate(s)"
  start_server "$port" "$dir" "$@"
  measure pesada "$framework" "$procs" "$port" /
  local rss
  rss=$(tree_rss_mb "$SERVER")
  measure leve "$framework" "$procs" "$port" /leve
  if [[ "$scenarios" == *cache* ]]; then
    measure cache "$framework" "$procs" "$port" /cache
  fi
  if [[ "$scenarios" == *fragmento* ]]; then
    measure fragmento "$framework" "$procs" "$port" /fragmento
  fi
  if [[ "$scenarios" == *flight* ]]; then
    # O payload RSC (Flight) que a navegação no cliente pede, sem o HTML.
    if [[ "$framework" == oxact-rsc ]]; then
      measure flight-pesada "$framework" "$procs" "$port" /_oxact/rsc -H "x-oxact-rsc: 1"
      measure flight-leve "$framework" "$procs" "$port" /_oxact/rsc/leve -H "x-oxact-rsc: 1"
    else
      measure flight-pesada "$framework" "$procs" "$port" "/?_rsc" -H "rsc: 1"
      measure flight-leve "$framework" "$procs" "$port" "/leve?_rsc" -H "rsc: 1"
    fi
  fi
  if [[ -n "${BENCH_COMPRESSION:-}" ]]; then
    # O que um navegador manda: cada servidor escolhe a codificação.
    measure pesada-navegador "$framework" "$procs" "$port" / -H "accept-encoding: gzip, deflate, br, zstd"
    measure leve-navegador "$framework" "$procs" "$port" /leve -H "accept-encoding: gzip, deflate, br, zstd"
    if [[ "$framework" == oxact && "$scenarios" != *nocomp* ]]; then
      measure pesada-zstd "$framework" "$procs" "$port" / -H "accept-encoding: zstd"
      measure pesada-gzip "$framework" "$procs" "$port" / -H "accept-encoding: gzip"
    fi
  fi
  printf 'meta\t%s\t%s\t%s\t%s\n' "$framework" "$procs" "$STARTUP_MS" "$rss" >> "$RAW"
  stop_server
}

{
  printf 'info\tdate\t%s\n' "$(date -u +%Y-%m-%dT%H:%MZ)"
  printf 'info\tcpu\t%s\n' "$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | xargs)"
  printf 'info\tthreads\t%s\n' "$WORKERS"
  [[ -n "$SERVER_CPUS" ]] && printf 'info\tpinned\tservidores em %s, gerador em %s\n' "$SERVER_CPUS" "$LOAD_CPUS"
  printf 'info\tconnections\t%s\n' "$CONNECTIONS"
  printf 'info\tduration\t%s\n' "$DURATION"
  printf 'info\trounds\t%s\n' "$ROUNDS"
  printf 'info\tload\t%s\n' "$(cut -d' ' -f1-3 /proc/loadavg)"
  printf 'info\tnode\t%s\n' "$(node --version)"
  command -v bun >/dev/null && printf 'info\tbun\t%s\n' "$(bun --version)"
} > "$RAW"

NEXT_BIN=node_modules/next/dist/bin/next
VINEXT_BIN=node_modules/vinext/dist/cli.js
RR_BIN=node_modules/@react-router/serve/bin.cjs
CLUSTER="$B/cluster.mjs"

# 1 núcleo de verdade: o servidor fica preso a uma CPU (com todas as suas
# threads: HTTP, GC, libuv), e o gerador de carga usa as outras.
FIRST_CPU="$(taskset -c "${SERVER_CPUS:-0-$(($(nproc --all) - 1))}" bash -c 'taskset -pc $$' | awk -F': ' '{print $2}' | cut -d, -f1 | cut -d- -f1)"
# O gerador fica fora do núcleo físico inteiro (sem o irmão de SMT).
SIBLINGS="$(cat /sys/devices/system/cpu/cpu"$FIRST_CPU"/topology/thread_siblings_list 2>/dev/null || echo "$FIRST_CPU")"
OTHER_CPUS="$(seq 0 $(($(nproc --all) - 1)) | { grep -vxF -f <(echo "$SIBLINGS" | tr ',' '\n' | while IFS=- read -r a b; do seq "$a" "${b:-$a}"; done) || true; } | paste -sd,)"
# Máquina pequena (ex.: runner de CI com 2 vCPUs): sem CPU sobrando, o gerador usa todas.
ONE_LOAD_CPUS="${LOAD_CPUS:-${OTHER_CPUS:-$(seq -s, 0 $(($(nproc --all) - 1)))}}"
printf 'info\tone_core\tCPU %s (gerador em %s)\n' "$FIRST_CPU" "$ONE_LOAD_CPUS" >> "$RAW"
ALL_SERVER_CPUS="$SERVER_CPUS"
ALL_LOAD_CPUS="$LOAD_CPUS"

for round in $(seq "$ROUNDS"); do
[[ "$ROUNDS" == 1 ]] || echo "==> rodada $round de $ROUNDS"
for procs in 1 "$WORKERS"; do
  if [[ "$procs" == 1 ]]; then
    SERVER_CPUS="$FIRST_CPU"; LOAD_CPUS="$ONE_LOAD_CPUS"
  else
    SERVER_CPUS="$ALL_SERVER_CPUS"; LOAD_CPUS="$ALL_LOAD_CPUS"
  fi
  if wants oxact; then
    target oxact "$procs" cache,fragmento "$B/oxact-app" \
      "$OXACT" start --dist dist --port "$((PORT_NEXT + 1))" --workers "$procs"
    if [[ -n "${BENCH_COMPRESSION:-}" ]]; then
      # Sem compressão (ex.: CDN na frente): a diferença é o custo de CPU.
      target oxact-sem-compressao "$procs" nocomp "$B/oxact-app" \
        "$OXACT" start --dist dist --port "$((PORT_NEXT + 1))" --workers "$procs" --compression off
    fi
  fi
  if wants oxact-rsc; then
    target oxact-rsc "$procs" cache,flight "$B/oxact-rsc-app" \
      "$OXACT" start --dist dist --port "$((PORT_NEXT + 1))" --workers "$procs"
  fi
  if wants next; then
    if [[ "$procs" == 1 ]]; then
      target next 1 cache,flight "$B/next-app" node "$NEXT_BIN" start -p "$((PORT_NEXT + 1))"
    else
      target next "$procs" cache,flight "$B/next-app" \
        node "$CLUSTER" "$procs" "$NEXT_BIN" start -p "$((PORT_NEXT + 1))"
    fi
  fi
  if wants vinext; then
    if [[ "$procs" == 1 ]]; then
      target vinext 1 cache,flight "$B/vinext-app" node "$VINEXT_BIN" start -p "$((PORT_NEXT + 1))"
    else
      target vinext "$procs" cache,flight "$B/vinext-app" \
        node "$CLUSTER" "$procs" "$VINEXT_BIN" start -p "$((PORT_NEXT + 1))"
    fi
  fi
  if wants react-router; then
    if [[ "$procs" == 1 ]]; then
      target react-router 1 - "$B/react-router-app" node "$RR_BIN" ./build/server/index.js
    else
      target react-router "$procs" - "$B/react-router-app" \
        node "$CLUSTER" "$procs" "$RR_BIN" ./build/server/index.js
    fi
  fi
  if wants node; then
    if [[ "$procs" == 1 ]]; then
      target node 1 - "$B/baseline" node dist/node.mjs
    else
      target node "$procs" - "$B/baseline" node "$CLUSTER" "$procs" dist/node.mjs
    fi
  fi
  if wants bun; then
    # N processos com reusePort na mesma porta.
    target bun "$procs" - "$B/baseline" \
      bash -c 'for _ in $(seq "$1"); do bun bun.tsx & done; wait' _ "$procs"
  fi
done
done

printf 'info\tload_end\t%s\n' "$(cut -d' ' -f1-3 /proc/loadavg)" >> "$RAW"

if [[ -n "${BENCH_EXTRAS:-}" ]]; then
  echo "==> extras: bytes por rota, PPR e WebSocket"
  BENCH_OXACT="$OXACT" node "$B/bytes.mjs"
  OXACT_BIN="$OXACT" node "$B/ppr.mjs"
  node "$B/ws.mjs" "$OXACT" 3690 >/dev/null
fi

node "$B/report.mjs" "$RAW" "$RESULTS" ${BENCH_ASSERT:+--assert}
node "$B/chart.mjs" "$RESULTS/latest.json" "$RESULTS/latest.html"
echo "==> gráfico em $RESULTS/latest.html"
