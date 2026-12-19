// Roda um servidor Node em N processos (node:cluster), dividindo a porta.
// Uso: node benchmarks/cluster.mjs <processos> <script> [args...]
// É como se roda Next/React Router em produção numa máquina multi-core
// (equivalente ao modo cluster do pm2).
import cluster from "node:cluster";

const [count, exec, ...args] = process.argv.slice(2);
cluster.setupPrimary({ exec, args });
for (let i = 0; i < Number(count); i++) cluster.fork();
cluster.on("exit", (worker, code) => {
  if (code !== 0) console.error(`processo ${worker.process.pid} saiu com ${code}`);
});
