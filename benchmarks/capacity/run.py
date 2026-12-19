"""Um servidor descartável por vez. Linux, Node 24, Python 3.11+."""
import argparse, fcntl, hashlib, http.client, json, os, re, select, signal, socket
import statistics, subprocess as sp, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PORT = 18461
URL = f"http://127.0.0.1:{PORT}/"
RELEASE = ROOT / "target/release"
HOST = ["--host", "127.0.0.1", "--port", str(PORT)]
COMMAND = {
    "rr": [RELEASE / "oxact", "start", "--workers", "1", *HOST],
    "rexapp": ["node_modules/@limlabs/rex-linux-x64/bin/rex", "start", *HOST],
    "jx": ["target/release/jx"],
    "forge": ["../Next.RS/target/release/forge", "start", *HOST],
}
# Referência C32 da tabela interativa. A rampa usa frações iguais por alvo.
REFERENCE = {"rr": 705, "rexapp": 584, "jx": 90, "forge": 19}
TICKS = os.sysconf("SC_CLK_TCK")
MIB = 2 ** 20

def probe():
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=4)
    try:
        c.request("GET", "/", headers={"Accept-Encoding": "identity"})
        r = c.getresponse()
        data = r.read()
        if r.status != 200 or data.count(b"<td>") != 1500 or r.getheader("Content-Encoding") not in (None, "identity"):
            raise ValueError("resposta de referência inválida")
        table = re.search(rb"<table.*?</table>", data, re.S)[0].replace(b"<!-- -->", b"")
        stamp = re.search(rb'data-render="(\d+)"', data)[1]
        return stamp, hashlib.sha256(table).hexdigest()
    finally:
        c.close()

def stats(pid, detail=False):
    pending, seen = [pid], set()
    ticks = rss = anon = pss = 0
    while pending:
        n = pending.pop()
        if n in seen:
            continue
        seen.add(n)
        base = Path("/proc") / str(n)
        try:
            a = (base / "stat").read_text().rsplit(")", 1)[1].split()
            if int(a[2]) != pid:
                continue
            ticks += int(a[11]) + int(a[12])
            rss += int(a[21]) * os.sysconf("SC_PAGE_SIZE")
            for children in base.glob("task/*/children"):
                pending.extend(map(int, children.read_text().split()))
            if detail:
                for line in (base / "smaps_rollup").read_text().splitlines():
                    if line.startswith("Pss:"):
                        pss += int(line.split()[1])
                    if line.startswith("Anonymous:"):
                        anon += int(line.split()[1])
        except (OSError, IndexError):
            if n == pid:
                raise
    return dict(rss=round(rss/MIB,3), cpu=ticks/TICKS, pss=round(pss/1024,3), anon=round(anon/1024,3))

def guard(server):
    if server.poll() is not None:
        raise RuntimeError(f"servidor encerrou com {server.returncode}")
    available = int(re.search(r"MemAvailable:\s+(\d+)",Path("/proc/meminfo").read_text())[1])
    sample = stats(server.pid)
    if available < 2048*1024 or sample["rss"] > 768:
        raise RuntimeError("limite preventivo de memória")
    return sample

def stop(process):
    if process is None:
        return
    try:
        os.killpg(process.pid,signal.SIGTERM)
        try:
            process.wait(timeout=4)
        except sp.TimeoutExpired:
            os.killpg(process.pid,signal.SIGKILL)
            process.wait()
    except ProcessLookupError:
        pass

def busy_seconds():
    # user + nice + system + irq + softirq + steal. guest já está em user.
    rows = Path("/proc/stat").read_text().splitlines()
    def busy(cpu):
        times = list(map(int, rows[cpu + 1].split()[1:9]))
        return (sum(times) - times[3] - times[4]) / TICKS
    return {cpu: busy(cpu) for cpu in (2, 10) if len(rows) > cpu + 1 and rows[cpu+1].startswith(f"cpu{cpu} ")}


def trial(name, app, repeat, log, mode="classic"):
    with socket.socket() as sock:
        if sock.connect_ex(("127.0.0.1",PORT)) == 0:
            raise RuntimeError("porta ocupada")
    server = sp.Popen(["taskset","-c","2",*COMMAND[name]], cwd=app, start_new_session=True,
                      stdout=log,stderr=log,env=dict(os.environ, NODE_ENV="production", PORT=str(PORT)))
    generator = None
    def emit(**fields):
        print(json.dumps(dict(name=name, trial=repeat, **fields)),flush=True)
    try:
        for _ in range(200):
            guard(server)
            try:
                stamp, digest = probe()
                break
            except ConnectionRefusedError:
                time.sleep(.025)
        else:
            raise TimeoutError("subida")
        if digest != "b1b14fd2468ec198f5c3d4eedd894dda24d28c5615d706c556d4b2be9339ef38":
            raise ValueError("HTML diferente da tabela de referência")
        time.sleep(1)
        def health(label):
            new, table = probe()
            if new == stamp or table != digest:
                raise ValueError("carimbo estático ou tabela diferente")
            emit(stage=label, table=table, **stats(server.pid,True))
        health("idle")
        generator = sp.Popen(["taskset","-c","4,5","node",HERE/"load.mjs"],stdin=sp.PIPE,
                             stdout=sp.PIPE, text=True, start_new_session=True)
        def phase(label, seconds, **config):
            before = guard(server)
            start_busy = busy_seconds()
            frequency = []
            started = time.monotonic()
            generator.stdin.write(json.dumps(dict(seconds=seconds,**config))+"\n")
            generator.stdin.flush()
            readings = []
            deadline = time.monotonic()+seconds+6
            # Compare as conclusões por segundo com o uso do irmão SMT.
            timeline = []
            prev_time, prev_busy, prev_cpu = started, start_busy, before["cpu"]
            while True:
                wait = .15
                if label == "closed" and len(timeline) < seconds:
                    wait = min(wait, max(0, started + len(timeline) + 1 - time.monotonic()))
                ready = select.select([generator.stdout], [], [], wait)[0]
                current = guard(server)
                now = time.monotonic()
                readings.append(current["rss"])
                if label == "closed" and len(timeline) < seconds and (ready or now >= started + len(timeline) + 1):
                    current_busy = busy_seconds()
                    dt = now - prev_time
                    timeline.append(dict(elapsed=round(now-started, 3),
                                         cpuPct=round(100*(current["cpu"]-prev_cpu)/dt, 2),
                                         cpu10Pct=round(100*(current_busy[10]-prev_busy[10])/dt, 2) if 10 in current_busy else None))
                    prev_time, prev_busy, prev_cpu = now, current_busy, current["cpu"]
                if ready:
                    break
                try:
                    frequency.append(int(Path("/sys/devices/system/cpu/cpu2/cpufreq/cpuinfo_avg_freq").read_text()))
                except (OSError, ValueError):
                    pass
                if time.monotonic()>deadline:
                    raise TimeoutError("gerador")
            result = json.loads(generator.stdout.readline())
            if timeline:
                result["timeline"] = timeline
            after = stats(server.pid,True)
            wall = time.monotonic()-started
            busy = {cpu: v-start_busy[cpu] for cpu,v in busy_seconds().items() if cpu in start_busy}
            cpu_time = after["cpu"] - before["cpu"]
            result.update(cpuPct=round(cpu_time*100/wall,2), otherPct=round((busy[2]-cpu_time)*100/wall,2),
                          cpu10Pct=round(busy[10]*100/wall,2) if 10 in busy else None,
                          MHz=round(statistics.median(frequency)/1000) if frequency else None)
            result.update(stage=label, seconds=seconds, **config, rss=statistics.median(readings or [after["rss"]]),
                          peakRss=max(readings+[after["rss"]]), anon=after["anon"], pss=after["pss"],
                          cpuMs=round(1000*(after["cpu"]-before["cpu"])/max(1,result["ok"]),4))
            emit(**result)
            return result

        def recover():
            recovered = phase("recovery",3,rate=10)
            time.sleep(1)
            health("end")
            return not recovered["errors"] and recovered["ok"]==30

        paired = mode != "classic"
        warm = phase("warm", 3 if paired else 2, concurrency=4 if paired else 1)
        if warm["errors"]:
            raise RuntimeError("erro no aquecimento")
        common = phase("common", 3 if paired else 6, rate=10)
        if common["errors"] or common["ok"] != common["scheduled"]:
            recover()
            raise RuntimeError("carga comum incompleta")
        previous = None
        concurrencies = (4,) if paired else (1,4,16,32)
        for c in (() if mode == "fixed" else concurrencies):
            current = phase("closed", 6 if paired else 3, concurrency=c)
            if current["errors"]:
                recover()
                raise RuntimeError("erro na concorrência")
            if previous and current["rps"] < previous["rps"]*1.10 and current["p95"] > previous["p95"]*1.5:
                emit(stage="plateau", concurrency=c)
                break
            previous = current
        if mode != "fixed":
            health("afterClosed")
        if mode == "c4":
            if not recover():
                raise RuntimeError("falha na recuperação")
            return
        rates = (300,400,500,600,700,800) if paired else sorted(
            set(max(11,round(REFERENCE[name]*x)) for x in (.5,.75,.90,1,1.15,1.3)))
        if mode == "fixed":
            rates = (400,)
        for rate in rates:
            current = phase("ramp", 6 if mode == "fixed" else 3, rate=rate)
            reason = None
            if current["errors"]:
                reason = "error"
            elif current["capDrops"]:
                reason = "cap"
            elif current["lagDrops"] or current["ok"] != current["scheduled"]:
                reason = "generator"
            elif current["inside"] < .95*current["scheduled"]:
                reason = "below95"
            elif current["p99"] > (120 if paired else 250):
                reason = "p99"
            if reason:
                emit(stage="limit",reason=reason,rate=rate)
                break
        else:
            emit(stage="limit",reason="safe ceiling")
        if not recover() or reason == "error":
            raise RuntimeError("falha na rampa ou recuperação")
    except Exception as exc:
        emit(stage="failure",cause=str(exc),serverExit=server.poll())
        raise
    finally:
        stop(generator)
        stop(server)

if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name", choices=COMMAND)
    parser.add_argument("app",type=Path)
    parser.add_argument("--rounds",type=int,default=3,choices=[1,2,3])
    parser.add_argument("--mode", choices=["classic", "paired", "c4", "fixed"], default="classic")
    args=parser.parse_args()
    if args.mode != "classic" and args.name not in ("rr", "rexapp"):
        parser.error("as taxas comuns altas exigem rr ou rexapp")
    with open(HERE/"run.py","rb") as lock, open(f"{args.name}.server.log","ab") as log:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        for i in range(args.rounds):
            trial(args.name,args.app,i+1,log,args.mode)
