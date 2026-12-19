//! Tarefas agendadas (Fase 15): `app/cron/<nome>.ts` com
//! `export const schedule = "*/5 * * * *"` e uma função default.
//!
//! Um agendador `tokio` por tarefa chama o isolate (`oxact:cron`) com
//! prazo. A mesma tarefa nunca roda duas vezes ao mesmo tempo: se a anterior
//! ainda está rodando, o horário é pulado (e contado). Com várias réplicas,
//! [`CronLock`] decide quem roda cada horário: [`FileLock`] (um arquivo por
//! tarefa, `--cron-lock <pasta>`) serve réplicas na mesma máquina ou num
//! disco compartilhado com `flock`; um lock no Redis (o `CacheStore`) entra
//! pelo mesmo trait.

mod expr;

use std::collections::HashMap;
use std::io::{Read as _, Seek as _, Write as _};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) use expr::Schedule;
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::watch;

/// Prazo padrão de uma execução.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
/// Teto do `timeout` de uma tarefa: uma hora.
const MAX_TIMEOUT: Duration = Duration::from_secs(3600);

/// Opções do agendador (CLI: `--cron`, `--cron-lock`).
#[derive(Debug, Clone, Default)]
pub struct CronOptions {
    /// Liga o agendador (padrão em `oxact start`).
    pub enabled: bool,
    /// Pasta dos locks: só uma réplica roda cada horário.
    pub lock_dir: Option<PathBuf>,
}

/// Uma tarefa, como o JS a declara (`oxact:cron-list`).
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct CronTask {
    pub name: String,
    pub schedule: String,
    /// Segundos.
    pub timeout: Option<f64>,
}

/// Uma execução reservada para esta réplica; solta o lock ao cair.
pub struct CronClaim(#[allow(dead_code)] Box<dyn Send>);

impl CronClaim {
    /// `guard` vive enquanto a execução dura (e solta a trava ao cair).
    pub fn new(guard: impl Send + 'static) -> Self {
        Self(Box::new(guard))
    }
}

/// Quem roda cada horário quando há várias réplicas.
pub trait CronLock: Send + Sync + 'static {
    /// Reserva o horário `tick` (segundos Unix) da tarefa `task`, que dura no
    /// máximo `timeout`. `None`: outra réplica já rodou ou está rodando.
    fn claim<'a>(
        &'a self,
        task: &'a str,
        tick: i64,
        timeout: Duration,
    ) -> BoxFuture<'a, Option<CronClaim>>;
}

/// Sem coordenação: cada processo roda as suas (uma réplica só).
pub struct LocalLock;

impl CronLock for LocalLock {
    fn claim<'a>(
        &'a self,
        _task: &'a str,
        _tick: i64,
        _timeout: Duration,
    ) -> BoxFuture<'a, Option<CronClaim>> {
        Box::pin(async { Some(CronClaim::new(())) })
    }
}

/// Um arquivo por tarefa com o último horário rodado, sob `flock`: o
/// primeiro processo a pegar o lock roda; os outros veem o horário já gravado
/// (ou o lock ocupado) e pulam.
pub struct FileLock {
    dir: PathBuf,
}

impl FileLock {
    pub fn new(dir: PathBuf) -> std::io::Result<Self> {
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir })
    }
}

impl CronLock for FileLock {
    fn claim<'a>(
        &'a self,
        task: &'a str,
        tick: i64,
        _timeout: Duration,
    ) -> BoxFuture<'a, Option<CronClaim>> {
        // Arquivo local, curto: sem `spawn_blocking`.
        let claim = self.claim_now(task, tick);
        Box::pin(async move { claim })
    }
}

impl FileLock {
    fn claim_now(&self, task: &str, tick: i64) -> Option<CronClaim> {
        let path = self.dir.join(format!("{task}.lock"));
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|error| tracing::error!(%error, path = %path.display(), "cron: lock"))
            .ok()?;
        // Ocupado: outra réplica está rodando esta tarefa agora.
        file.try_lock().ok()?;
        let mut text = String::new();
        let _ = file.read_to_string(&mut text);
        if text.trim().parse::<i64>().is_ok_and(|last| last >= tick) {
            return None;
        }
        let written = file
            .set_len(0)
            .and_then(|()| file.rewind())
            .and_then(|()| file.write_all(tick.to_string().as_bytes()))
            .and_then(|()| file.sync_data());
        if let Err(error) = written {
            tracing::error!(%error, path = %path.display(), "cron: gravando o lock");
            return None;
        }
        // O lock vale enquanto o arquivo estiver aberto (a execução inteira).
        Some(CronClaim::new(file))
    }
}

/// Números de uma tarefa.
#[derive(Debug, Default)]
pub(crate) struct TaskStats {
    pub runs: AtomicU64,
    pub failures: AtomicU64,
    pub timeouts: AtomicU64,
    /// Horário pulado: a execução anterior ainda rodava.
    pub skipped: AtomicU64,
    /// Horário que outra réplica pegou.
    pub elsewhere: AtomicU64,
    pub last_ms: AtomicU64,
}

/// O agendador em execução.
pub(crate) struct Scheduler {
    stop: watch::Sender<bool>,
    running: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    pub stats: Arc<HashMap<String, Arc<TaskStats>>>,
}

fn unix_now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64())
}

/// Lê as tarefas do código de servidor e valida os horários.
pub(crate) async fn load(pool: &oxact_runtime::RenderPool) -> anyhow::Result<Vec<CronTask>> {
    let value = pool
        .invoke("oxact:cron-list", Value::Null)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    if value.is_null() {
        return Ok(Vec::new());
    }
    let tasks: Vec<CronTask> = serde_json::from_value(value)?;
    for task in &tasks {
        Schedule::parse(&task.schedule).map_err(|e| {
            anyhow::anyhow!("app/cron/{}: schedule {:?}: {e}", task.name, task.schedule)
        })?;
        if !task
            .name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            anyhow::bail!("app/cron/{}: nome inválido", task.name);
        }
    }
    Ok(tasks)
}

impl Scheduler {
    /// Sobe um laço por tarefa.
    pub(crate) fn start(
        pool: oxact_runtime::RenderPool,
        tasks: Vec<CronTask>,
        lock: Arc<dyn CronLock>,
    ) -> Self {
        let (stop, stopped) = watch::channel(false);
        let running: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>> = Arc::default();
        let mut stats = HashMap::new();
        for task in tasks {
            let Ok(schedule) = Schedule::parse(&task.schedule) else {
                continue;
            };
            let flag = Arc::new(AtomicBool::new(false));
            running
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(task.name.clone(), Arc::clone(&flag));
            let task_stats = Arc::new(TaskStats::default());
            stats.insert(task.name.clone(), Arc::clone(&task_stats));
            let timeout = task
                .timeout
                .filter(|s| s.is_finite() && *s > 0.0)
                .map_or(DEFAULT_TIMEOUT, Duration::from_secs_f64)
                .min(MAX_TIMEOUT);
            tracing::info!(task = %task.name, schedule = %task.schedule, "cron agendado");
            let job = Job {
                pool: pool.clone(),
                name: task.name,
                timeout,
                running: flag,
                stats: task_stats,
                lock: Arc::clone(&lock),
            };
            tokio::spawn(job.run(schedule, stopped.clone()));
        }
        Self {
            stop,
            running,
            stats: Arc::new(stats),
        }
    }

    fn log_totals(&self) {
        for (task, stats) in self.stats.iter() {
            tracing::info!(
                task = %task,
                runs = stats.runs.load(Ordering::Relaxed),
                failures = stats.failures.load(Ordering::Relaxed),
                timeouts = stats.timeouts.load(Ordering::Relaxed),
                skipped = stats.skipped.load(Ordering::Relaxed),
                elsewhere = stats.elsewhere.load(Ordering::Relaxed),
                "cron: totais"
            );
        }
    }

    /// Para de agendar (as execuções em andamento seguem).
    pub(crate) fn halt(&self) {
        let _ = self.stop.send(true);
    }

    /// Para de agendar e espera as execuções em andamento, até `timeout`.
    pub(crate) async fn shutdown(&self, timeout: Duration) {
        self.halt();
        let deadline = Instant::now() + timeout;
        loop {
            let busy: Vec<String> = self
                .running
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|(_, flag)| flag.load(Ordering::Acquire))
                .map(|(name, _)| name.clone())
                .collect();
            if busy.is_empty() {
                self.log_totals();
                return;
            }
            if Instant::now() >= deadline {
                tracing::warn!(?busy, "cron: execuções ainda rodando no encerramento");
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

struct Job {
    pool: oxact_runtime::RenderPool,
    name: String,
    timeout: Duration,
    running: Arc<AtomicBool>,
    stats: Arc<TaskStats>,
    lock: Arc<dyn CronLock>,
}

impl Job {
    async fn run(self, schedule: Schedule, mut stopped: watch::Receiver<bool>) {
        let job = Arc::new(self);
        loop {
            let now = unix_now();
            let Some(tick) = schedule.next_after(now.floor() as i64) else {
                tracing::warn!(task = %job.name, "cron: o horário nunca acontece");
                return;
            };
            let wait = Duration::from_secs_f64((tick as f64 - now).max(0.0));
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                _ = stopped.wait_for(|stop| *stop) => return,
            }
            // O relógio do tokio pode acordar um pouco antes do segundo virar.
            let late = unix_now() - tick as f64;
            if late < 0.0 {
                tokio::time::sleep(Duration::from_secs_f64(-late)).await;
            }
            if job.running.load(Ordering::Acquire) {
                let skipped = job.stats.skipped.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::warn!(task = %job.name, skipped, "cron: execução anterior ainda rodando; horário pulado");
                continue;
            }
            let Some(claim) = job.lock.claim(&job.name, tick, job.timeout).await else {
                job.stats.elsewhere.fetch_add(1, Ordering::Relaxed);
                tracing::debug!(task = %job.name, tick, "cron: horário de outra réplica");
                continue;
            };
            job.running.store(true, Ordering::Release);
            let job = Arc::clone(&job);
            tokio::spawn(async move {
                job.execute(tick).await;
                drop(claim);
                job.running.store(false, Ordering::Release);
            });
        }
    }

    async fn execute(&self, tick: i64) {
        let started = Instant::now();
        let payload = json!({ "name": self.name, "scheduledAt": tick * 1000 });
        let span = crate::observe::root("cron", &self.name);
        let outcome = tracing::Instrument::instrument(
            tokio::time::timeout(self.timeout, self.pool.invoke("oxact:cron", payload)),
            span.clone(),
        )
        .await;
        match &outcome {
            Ok(Ok(reply)) if reply.get("ok").and_then(Value::as_bool) != Some(false) => {
                crate::observe::outcome(&span, "ok", None);
            }
            Ok(_) => crate::observe::outcome(&span, "failed", Some("a tarefa lançou")),
            Err(_) => crate::observe::outcome(&span, "timeout", Some("passou do prazo")),
        }
        let ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.stats.last_ms.store(ms, Ordering::Relaxed);
        let runs = self.stats.runs.fetch_add(1, Ordering::Relaxed) + 1;
        match outcome {
            Ok(Ok(reply)) if reply.get("ok").and_then(Value::as_bool) != Some(false) => {
                tracing::info!(task = %self.name, ms, runs, "cron: concluída");
            }
            Ok(Ok(_)) => {
                let failures = self.stats.failures.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::error!(task = %self.name, ms, runs, failures, "cron: a tarefa lançou");
            }
            Ok(Err(error)) => {
                let failures = self.stats.failures.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::error!(task = %self.name, %error, ms, runs, failures, "cron: falhou");
            }
            Err(_) => {
                self.stats.failures.fetch_add(1, Ordering::Relaxed);
                let timeouts = self.stats.timeouts.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::error!(
                    task = %self.name,
                    limit_ms = self.timeout.as_millis() as u64,
                    timeouts,
                    "cron: passou do prazo (abortada)"
                );
            }
        }
    }
}

/// O lock conforme as opções: `--cron-lock <pasta>` vence; senão, com um
/// cache compartilhado que tem trava (Redis), `SET NX PX` entre réplicas;
/// senão, só no processo.
pub(crate) async fn lock_for(
    options: &CronOptions,
    cache: &oxact_runtime::cache::Cache,
) -> anyhow::Result<Arc<dyn CronLock>> {
    if let Some(dir) = &options.lock_dir {
        return Ok(Arc::new(FileLock::new(dir.clone()).map_err(|e| {
            anyhow::anyhow!("--cron-lock {}: {e}", dir.display())
        })?));
    }
    if let Some(lock) = crate::replicas::StoreLock::connect(cache).await {
        tracing::info!("cron: trava no cache compartilhado (uma réplica por horário)");
        return Ok(Arc::new(lock));
    }
    Ok(Arc::new(LocalLock))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_lock_runs_each_tick_once() {
        let dir = std::env::temp_dir().join(format!("rr-cron-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let a = FileLock::new(dir.clone()).unwrap();
        let b = FileLock::new(dir.clone()).unwrap();
        let claim = a.claim_now("limpar", 100).expect("a pega o horário 100");
        // Enquanto `a` roda, `b` não pega nem o mesmo nem o próximo horário.
        assert!(b.claim_now("limpar", 100).is_none());
        assert!(b.claim_now("limpar", 160).is_none());
        // Outra tarefa é independente.
        assert!(b.claim_now("outra", 100).is_some());
        drop(claim);
        // O 100 já rodou; o 160 ainda não.
        assert!(b.claim_now("limpar", 100).is_none());
        assert!(b.claim_now("limpar", 160).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
