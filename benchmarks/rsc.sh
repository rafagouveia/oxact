#!/usr/bin/env bash
# Modo RSC (ADR-0014) contra o SSR padrão, e o SSR padrão contra uma versão de
# referência (ex.: a main), nas mesmas páginas do benchmark, com o gerador de
# carga do repositório. Mede req/s, p50, p99, CPU por requisição, RSS e o
# tempo até o primeiro 200 (boot com snapshot).
#
# Uso: benchmarks/rsc.sh [conexões] [segundos] [rodadas]
#   OXACT_BIN / LOADGEN_BIN  binários (padrão: target/release); copie-os
#                                para fora do target/ antes de medir
#   BASE_BIN / BASE_APP          referência opcional: binário e pasta do
#                                benchmarks/oxact-app de outra versão
#   SERVER_CPUS / LOAD_CPUS      núcleos do servidor e do gerador (N threads)
#   ONE_CPU / ONE_LOAD_CPUS      o mesmo, com 1 núcleo
#   SKIP_BUILD=1                 não refaz os builds
# Saída: benchmarks/results/rsc-raw.tsv (uma linha por medição).
set -euo pipefail
set -m
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
B="$ROOT/benchmarks"
CONNECTIONS="${1:-64}"
DURATION="${2:-10}"
ROUNDS="${3:-3}"
BIN="${OXACT_BIN:-$ROOT/target/release/oxact}"
LOAD="${LOADGEN_BIN:-$ROOT/target/release/oxact-loadgen}"
SERVER_CPUS="${SERVER_CPUS:-0-3,8-11}"
LOAD_CPUS="${LOAD_CPUS:-4-7,12-15}"
ONE_CPU="${ONE_CPU:-0}"
ONE_LOAD_CPUS="${ONE_LOAD_CPUS:-1-7,9-15}"
OUT="${OUT:-$B/results/rsc-raw.tsv}"
PORT="${PORT_BASE:-3640}"
TICK="$(getconf CLK_TCK)"

# alvo: rótulo|binário|pasta do app
TARGETS=("ssr|$BIN|$B/oxact-app" "rsc|$BIN|$B/oxact-rsc-app")
if [[ -n "${BASE_BIN:-}" ]]; then TARGETS=("base|$BASE_BIN|$BASE_APP" "${TARGETS[@]}"); fi

for target in "${TARGETS[@]}"; do
  IFS='|' read -r _ bin dir <<<"$target"
  cp "$B"/shared/*-page.tsx "$dir/app/"
  [[ "${SKIP_BUILD:-}" == 1 ]] || "$bin" build --app "$dir" >/dev/null
done

SERVER=""
stop() {
  [[ -n "$SERVER" ]] || return 0
  kill "$SERVER" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$SERVER" 2>/dev/null || break; sleep 0.1; done
  kill -9 "$SERVER" 2>/dev/null || true
  wait "$SERVER" 2>/dev/null || true
  SERVER=""
}
trap stop EXIT

start() { # start <binário> <pasta> <workers> <cpus>
  local t0
  t0=$(date +%s%N)
  PORT=$((PORT + 1))
  (cd "$2" && exec taskset -c "$4" "$1" start --dist dist --port "$PORT" --workers "$3") >"$B/results/rsc-server.log" 2>&1 &
  SERVER=$!
  for _ in $(seq 1 3000); do
    curl -fs -o /dev/null "http://127.0.0.1:$PORT/" && { BOOT_MS=$(( ($(date +%s%N) - t0) / 1000000 )); return 0; }
    sleep 0.005
  done
  echo "não subiu: $2" >&2
  return 1
}

cpu_ticks() { awk '{print $14 + $15}' "/proc/$1/stat"; }
rss_mb() { awk '/VmRSS/ {printf "%.0f", $2 / 1024}' "/proc/$1/status"; }

measure() { # measure <alvo> <threads> <cenário> <caminho> <cpus do gerador> [header]
  local c0 c1 row header=()
  [[ -n "${6:-}" ]] && header=(-H "$6")
  taskset -c "$5" "$LOAD" "http://127.0.0.1:$PORT$4" -c "$CONNECTIONS" -d 2 -w 0 -l warm "${header[@]}" >/dev/null
  c0=$(cpu_ticks "$SERVER")
  row=$(taskset -c "$5" "$LOAD" "http://127.0.0.1:$PORT$4" -c "$CONNECTIONS" -d "$DURATION" -w 0 -l "$1" "${header[@]}")
  c1=$(cpu_ticks "$SERVER")
  # | rótulo | req/s | p50 | p99 | máx | KB | erros |
  echo "$row" | awk -F'|' -v app="$1" -v t="$2" -v s="$3" -v cpu="$((c1 - c0))" -v tick="$TICK" -v d="$DURATION" \
    -v rss="$(rss_mb "$SERVER")" -v round="$ROUND" -v OFS='\t' '{
      gsub(/ /, ""); reqs = $3 * d;
      print "run", round, app, t, s, $3, $4, $5, $7, $8, (reqs > 0 ? cpu / tick / reqs * 1e6 : 0), rss }' | tee -a "$OUT"
}

{
  printf 'info\tdate\t%s\n' "$(date -u +%Y-%m-%dT%H:%MZ)"
  printf 'info\tcpu\t%s\n' "$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | xargs)"
  printf 'info\tload\t%s\n' "$(cut -d' ' -f1-3 /proc/loadavg)"
  printf 'info\tconnections\t%s\ninfo\tduration\t%s\n' "$CONNECTIONS" "$DURATION"
  printf '#\trodada\talvo\tthreads\tcenário\treq/s\tp50\tp99\tKB\terros\tcpu_us_por_req\trss_mb\n'
} > "$OUT"

for ROUND in $(seq "$ROUNDS"); do
  for mode in 1 8; do
    if [[ $mode == 1 ]]; then cpus=$ONE_CPU; load=$ONE_LOAD_CPUS; else cpus=$SERVER_CPUS; load=$LOAD_CPUS; fi
    for target in "${TARGETS[@]}"; do
      IFS='|' read -r label bin dir <<<"$target"
      start "$bin" "$dir" "$mode" "$cpus"
      printf 'boot\t%s\t%s\t%s\t%s\n' "$ROUND" "$label" "$mode" "$BOOT_MS" | tee -a "$OUT"
      for page in "pesada /" "leve /leve" "cache /cache" "fragmento /fragmento"; do
        set -- $page
        measure "$label" "$mode" "$1" "$2" "$load"
      done
      if [[ $label == rsc ]]; then
        measure "$label" "$mode" "pesada-flight" "/_oxact/rsc" "$load" "x-oxact-rsc: 1"
        measure "$label" "$mode" "leve-flight" "/_oxact/rsc/leve" "$load" "x-oxact-rsc: 1"
      fi
      stop
    done
  done
done
printf 'info\tload_fim\t%s\n' "$(cut -d' ' -f1-3 /proc/loadavg)" >> "$OUT"
