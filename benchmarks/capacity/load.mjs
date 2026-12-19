// HTTP local, sem redirecionamento. O servidor é iniciado e encerrado pelo runner.
import http from "node:http";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

const now = () => performance.now();
const host = "127.0.0.1";
const port = 18461;
const limit = 96;
const agent = new http.Agent({ keepAlive: true, maxSockets: limit, scheduling: "fifo" });
const round = x => Math.round(x * 1000) / 1000;
const quantile = (values, q) => values[Math.ceil(values.length * q) - 1];
assert.equal(quantile([1, 2, 3, 4], 0.5), 2);

function request() {
  return new Promise((resolve, reject) => {
    const req = http.get({ host, port, path: "/", agent, headers: { "accept-encoding": "identity" },
      signal: AbortSignal.timeout(4000) }, res => {
      let bytes = 0;
      const first = now();
      res.on("data", chunk => { bytes += chunk.length; });
      res.on("error", reject);
      res.on("end", () => {
        if (res.statusCode !== 200 || !res.complete || bytes < 79000 || bytes > 90000 ||
            ![undefined, "identity"].includes(res.headers["content-encoding"])) {
          reject(Error(`HTTP ${res.statusCode}, ${bytes} bytes`));
        } else resolve(first);
      });
    });
    req.on("error", reject);
  });
}

async function phase({ rate, concurrency, seconds }) {
  assert(Number.isInteger(seconds) && seconds >= 1 && seconds <= 8);
  assert(rate ? Number.isInteger(rate) && rate <= 1000 && rate > 0 && !concurrency :
    Number.isInteger(concurrency) && concurrency > 0 && concurrency <= 32);
  const samples = [], errors = [], pending = new Set();
  let lagDrops = 0, capDrops = 0, peak = 0, inside = 0, last = 0;
  let lastDispatch = 0;
  const perSecond = Array(seconds).fill(0);
  const cpu = process.cpuUsage();
  const start = now(), end = start + seconds * 1000;
  async function one(due) {
    const sent = now();
    lastDispatch = sent;
    try {
      const first = await request();
      const done = now();
      last = Math.max(last, done);
      if (done < end) {
        inside++;
        perSecond[Math.floor((done - start) / 1000)]++;
      }
      samples.push([done - due, done - sent, sent - due, first - sent, done - first]);
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (rate) {
    for (let i = 0; i < rate * seconds && !errors.length; i++) {
      const due = start + i * 1000 / rate;
      while (now() < due) await sleep(Math.max(1, Math.floor(due - now())));
      // Não descarregue uma rajada para compensar atraso do gerador.
      if (errors.length) break;
      if (now() - due > 10) {
        lagDrops++;
        if (lagDrops > rate * seconds * 0.01) break;
        continue;
      }
      if (pending.size >= limit) {
        capDrops++;
        break;
      }
      const task = one(due).finally(() => pending.delete(task));
      pending.add(task);
      peak = Math.max(peak, pending.size);
    }
    await Promise.all(pending);
  } else {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (now() < end && !errors.length) await one(now());
    }));
  }
  if (now() < end && !errors.length) await sleep(end - now());
  const elapsed = (now() - start) / 1000;
  const usage = process.cpuUsage(cpu);
  const metric = (i, q) => samples.length ? round(quantile(samples.map(s => s[i]).sort((a,b) => a-b), q)) : null;
  const missed = lagDrops + capDrops;
  const unattempted = rate ? rate * seconds - samples.length - errors.length - missed : 0;
  assert(unattempted >= 0 && perSecond.reduce((a, b) => a + b) === inside);
  return { lagDrops, capDrops, unattempted, perSecond, late: samples.length - inside,
    lastDispatchMs: round(lastDispatch - start),
    afterLastDispatchMs: round(Math.max(0, last - lastDispatch)),
    drainMs: round(Math.max(0, last - end)), ok: samples.length, errors: errors.length, firstError: errors[0], elapsed: round(elapsed),
    scheduled: rate ? rate * seconds : undefined, missed, peak: rate ? peak : concurrency,
    inside, rps: round(samples.length / elapsed), windowRps: round(inside / seconds),
    p50: metric(0,.5), p95: metric(0,.95), p99: metric(0,.99), sentP99: metric(1,.99),
    lag99: metric(2,.99), headers50: metric(3,.5), headers99: metric(3,.99),
    tail50: metric(4,.5), tail99: metric(4,.99), generatorPct: round((usage.user + usage.system) / (elapsed * 1e4)) };
}

import { createInterface } from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  console.log(JSON.stringify(await phase(JSON.parse(line))));
}
agent.destroy();
