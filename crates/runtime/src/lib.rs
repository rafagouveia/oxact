//! Runtime JavaScript do oxact.
//!
//! Mantém um pool de isolates V8 (um por thread) que executam o código de
//! servidor da aplicação. É a única crate do framework que depende de
//! `deno_core` (ADR-0002).
//!
//! Garantias de robustez:
//! - cada requisição vai para o isolate menos carregado;
//! - o streaming tem backpressure (buffer limitado por renderização);
//! - a renderização é abortada quando o cliente desconecta ou estoura o tempo;
//! - JS preso em loop síncrono ou acima do limite de heap é interrompido, e o
//!   isolate é recriado.

pub mod cache;
mod data;
mod dev;
mod ops;
mod services;
pub mod store;
mod trace;
pub mod upload;
mod web;
mod worker;

pub use ops::COOKIES_HEADER;
pub use services::{Realtime, Services, WsMessage};

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use serde::Serialize;
use tokio::sync::mpsc;

/// De onde vem o código de servidor que os isolates executam.
#[derive(Debug, Clone)]
pub enum ServerSource {
    /// Produção: bundle ESM único gerado pelo `vite build --ssr`.
    Bundle(String),
    /// Produção: snapshot do V8 com o bundle já avaliado ([`create_snapshot`]).
    /// O isolate sobe sem interpretar o React de novo.
    Snapshot(Arc<[u8]>),
    /// Desenvolvimento (ADR-0004): os módulos vêm do Vite, um a um, por um
    /// `ModuleRunner` que roda dentro do isolate.
    Dev(DevSource),
}

#[derive(Debug, Clone)]
pub struct DevSource {
    /// Origem HTTP do Vite (ex.: `http://127.0.0.1:5173`).
    pub vite_origin: String,
    /// Código de `vite/module-runner`, servido pelo plugin.
    pub module_runner: String,
    /// Entry de servidor da aplicação (ex.: `/src/entry-server.ts`).
    pub entry: String,
}

/// Limites aplicados a cada isolate e a cada renderização.
#[derive(Debug, Clone)]
pub struct Limits {
    /// Tempo máximo de uma renderização, do início ao último byte.
    pub render_timeout: Duration,
    /// Tempo máximo de JS síncrono sem devolver o controle ao event loop.
    pub cpu_time: Duration,
    /// Limite de heap do V8 por isolate.
    pub max_heap_bytes: usize,
    /// Pedaços de HTML que podem ficar esperando o cliente ler.
    pub stream_buffer: usize,
    /// Renderizações intercaladas por isolate (ex.: várias em Suspense).
    pub max_inflight_per_isolate: usize,
    /// Tempo máximo de um lote de `after()` depois da resposta. Estourado,
    /// o lote deixa de contar (o isolate não espera por ele); o JS síncrono
    /// continua limitado por `cpu_time`.
    pub after_timeout: Duration,
    /// Lotes de `after()` esperando ou rodando por isolate; acima disso os
    /// novos são descartados com um aviso.
    pub max_after_per_isolate: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            render_timeout: Duration::from_secs(30),
            cpu_time: Duration::from_secs(5),
            max_heap_bytes: 512 * 1024 * 1024,
            stream_buffer: 32,
            max_inflight_per_isolate: 64,
            after_timeout: Duration::from_secs(10),
            max_after_per_isolate: 1024,
        }
    }
}

#[derive(Clone, Default)]
pub struct PoolOptions {
    pub workers: usize,
    pub limits: Limits,
    /// Hosts que o `fetch` do servidor pode acessar (ex.: `api.stripe.com`,
    /// `*.exemplo.com:8443`). Vazio nega tudo; `*` libera qualquer host.
    pub allow_net: Vec<String>,
    /// Banco exposto ao JS como `db` (ADR-0007).
    pub database: Option<Arc<oxact_db::Database>>,
    /// Cache compartilhado; criado com 256 MiB se `None`.
    pub cache: Option<Arc<cache::Cache>>,
}

impl std::fmt::Debug for PoolOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PoolOptions")
            .field("workers", &self.workers)
            .field("limits", &self.limits)
            .field("allow_net", &self.allow_net)
            .field("database", &self.database.as_ref().map(|db| db.dialect()))
            .field("cache", &self.cache)
            .finish()
    }
}

/// Dados de uma renderização, enviados ao código de servidor.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderInput {
    /// Caminho e query da requisição (ex.: `/tarefas?pagina=2`).
    pub url: String,
    /// Módulos ES do cliente que o HTML deve carregar para hidratar.
    pub bootstrap_modules: Vec<String>,
    /// Sessão já verificada pelo Rust (`{ user, data }`), se houver.
    pub session: Option<serde_json::Value>,
    /// Nonce da Content-Security-Policy desta resposta: o React o põe nos
    /// scripts que gera. `None` com a CSP desligada.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
    /// Headers da requisição já filtrados, `nome\nvalor\n...`. Vão ao JS
    /// como um argumento à parte (fora do JSON), interpretados só se alguém
    /// chamar `headers()` ou `cookies()`.
    #[serde(skip)]
    pub headers: String,
    /// Método HTTP (route handlers).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// 401/403 decidido pelo Rust (policy da rota): o JS só renderiza a
    /// página especial, nada da rota roda.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    /// Corpo da requisição (route handlers), entregue ao JS como `Uint8Array`.
    #[serde(skip)]
    pub body: Option<Bytes>,
    /// Tempo máximo desta renderização, no lugar de `Limits::render_timeout`
    /// (ex.: `maxDuration` de um route handler com SSE).
    #[serde(skip)]
    pub timeout: Option<Duration>,
    /// `"flight"`: só o Flight da rota (navegação no modo RSC, ADR-0014). O
    /// Rust decide o tipo da resposta; o JS não escolhe o `content-type`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    /// Estado de `useActionState` depois de um formulário enviado sem JS:
    /// `[estado, chave, id da action, 0]`, no formato que o React espera.
    #[serde(skip_serializing_if = "Option::is_none")]
    /// Em caixa: é raro e não deve aumentar todo `RenderInput`.
    pub form_state: Option<Box<serde_json::Value>>,
    /// PPR (`kind: "resume"`): o estado adiado do shell, guardado pelo
    /// servidor desde o prerender, devolvido ao JS como veio.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ppr: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("falha ao iniciar o isolate {index}: {message}")]
    Startup { index: usize, message: String },
    #[error("nenhum isolate disponível")]
    PoolClosed,
}

/// Erro ocorrido durante uma renderização, depois que ela começou.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct RenderError(pub String);

/// Status e headers definidos pelo código de servidor antes do primeiro byte.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponseHead {
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

/// Saída de uma renderização.
#[derive(Debug)]
pub enum Output {
    /// Vem no máximo uma vez, antes de qualquer pedaço.
    Head(ResponseHead),
    Chunk(Bytes),
}

#[derive(Debug)]
pub(crate) enum RenderEvent {
    Head(ResponseHead),
    Chunk(Bytes),
    /// Resposta JSON de um invoke.
    Reply(String),
    End(Result<(), RenderError>),
}

pub(crate) enum JobKind {
    Render(RenderInput),
    /// Chamada nomeada que devolve JSON (ex.: executar uma action).
    Invoke {
        name: String,
        payload: serde_json::Value,
    },
}

pub(crate) struct Job {
    kind: JobKind,
    reply: mpsc::Sender<RenderEvent>,
    /// Span de quem pediu (o da requisição), com a telemetria ligada.
    parent: Option<tracing::Span>,
}

/// Saída de uma renderização em streaming. Ao ser descartada, a renderização
/// em andamento é abortada no isolate.
pub struct RenderStream {
    rx: mpsc::Receiver<RenderEvent>,
    done: bool,
}

impl RenderStream {
    /// Próxima saída. `None` quando a renderização terminou com sucesso.
    pub async fn next(&mut self) -> Option<Result<Output, RenderError>> {
        if self.done {
            return None;
        }
        let event = self.rx.recv().await;
        self.output(event)
    }

    /// A renderização já terminou (com sucesso ou erro já entregue).
    pub fn is_done(&self) -> bool {
        self.done
    }

    /// Como `next`, sem esperar: `Err(())` se a próxima saída ainda não chegou.
    /// Serve para juntar uma resposta que já terminou num corpo só.
    #[allow(clippy::result_unit_err)]
    pub fn try_next(&mut self) -> Result<Option<Result<Output, RenderError>>, ()> {
        if self.done {
            return Ok(None);
        }
        match self.rx.try_recv() {
            Ok(event) => Ok(self.output(Some(event))),
            Err(mpsc::error::TryRecvError::Empty) => Err(()),
            Err(mpsc::error::TryRecvError::Disconnected) => Ok(self.output(None)),
        }
    }

    fn output(&mut self, event: Option<RenderEvent>) -> Option<Result<Output, RenderError>> {
        match event {
            Some(RenderEvent::Head(head)) => Some(Ok(Output::Head(head))),
            Some(RenderEvent::Chunk(bytes)) => Some(Ok(Output::Chunk(bytes))),
            Some(RenderEvent::Reply(_)) => Some(Err(RenderError(
                "resposta de invoke numa renderização".into(),
            ))),
            Some(RenderEvent::End(Ok(()))) => {
                self.done = true;
                None
            }
            Some(RenderEvent::End(Err(error))) => {
                self.done = true;
                Some(Err(error))
            }
            None => {
                self.done = true;
                Some(Err(RenderError(
                    "o isolate encerrou durante a renderização".into(),
                )))
            }
        }
    }
}

struct WorkerHandle {
    tx: mpsc::Sender<Job>,
    /// Renderizações em fila ou em andamento neste isolate.
    load: Arc<AtomicUsize>,
    /// Runtime tokio (de uma thread) onde o isolate roda.
    runtime: tokio::runtime::Handle,
}

impl WorkerHandle {
    #[expect(
        clippy::result_large_err,
        reason = "o pool reutiliza o mesmo Job em outro worker sem alocar ao fechar o canal"
    )]
    async fn enqueue(&self, job: Job) -> Result<(), Job> {
        // O produtor pode ser cancelado enquanto espera. Só conte após reservar a vaga.
        let Ok(permit) = self.tx.reserve().await else {
            return Err(job);
        };
        self.load.fetch_add(1, Ordering::Relaxed);
        permit.send(job);
        Ok(())
    }
}

static NEXT_POOL_ID: AtomicUsize = AtomicUsize::new(0);

/// Quantos renders a mais que o isolate menos ocupado o local aceita antes de
/// mandar o job para outra thread. Com 2, a página pesada teve o melhor p99
/// (8 threads: ~40 ms contra ~48 ms sem folga); a leve não muda.
const LOCAL_SLACK: usize = 2;

/// Pool de isolates V8. Barato de clonar.
#[derive(Clone)]
pub struct RenderPool {
    id: usize,
    workers: Arc<[WorkerHandle]>,
    next: Arc<AtomicUsize>,
    stream_buffer: usize,
    cache: Arc<cache::Cache>,
    services: Arc<Services>,
}

impl RenderPool {
    /// Sobe os isolates e espera todos ficarem prontos. Bloqueia a thread
    /// atual: em contexto async, chame dentro de `spawn_blocking`.
    pub fn start(source: ServerSource, options: PoolOptions) -> Result<Self, RuntimeError> {
        apply_v8_flags();
        install_crypto_provider();
        deno_core::JsRuntime::init_platform(None);

        let count = options.workers.max(1);
        let source = Arc::new(source);
        let limits = Arc::new(options.limits);
        let allow_net = Arc::new(options.allow_net);
        // Runtime onde o pool do banco vive (o que chamou `start`).
        let io = tokio::runtime::Handle::try_current().ok();
        let shared_cache = options
            .cache
            .clone()
            .unwrap_or_else(|| Arc::new(cache::Cache::new(256 * 1024 * 1024)));
        let watchdog = worker::Watchdog::start(limits.cpu_time);
        let services = Arc::new(Services::default());
        let pool_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        // Um isolate por CPU permitida: cada thread fica numa CPU.
        let pin_threads =
            count > 1 && std::thread::available_parallelism().is_ok_and(|cpus| cpus.get() == count);

        let mut channels = Vec::with_capacity(count);
        let mut readiness = Vec::with_capacity(count);
        for index in 0..count {
            let (tx, rx) = mpsc::channel(1024);
            let load = Arc::new(AtomicUsize::new(0));
            readiness.push(worker::spawn(worker::WorkerConfig {
                index,
                pool_id,
                source: Arc::clone(&source),
                limits: Arc::clone(&limits),
                allow_net: Arc::clone(&allow_net),
                database: options.database.clone(),
                cache: Arc::clone(&shared_cache),
                io: io.clone(),
                jobs: rx,
                load: Arc::clone(&load),
                watchdog: watchdog.clone(),
                pin_thread: pin_threads,
                services: Arc::clone(&services),
            }));
            channels.push((tx, load));
        }

        let mut handles = Vec::with_capacity(count);
        for (index, (ready, (tx, load))) in readiness.into_iter().zip(channels).enumerate() {
            match ready.recv() {
                Ok(Ok(runtime)) => handles.push(WorkerHandle { tx, load, runtime }),
                Ok(Err(message)) => return Err(RuntimeError::Startup { index, message }),
                Err(_) => {
                    return Err(RuntimeError::Startup {
                        index,
                        message: "a thread do isolate encerrou antes de ficar pronta".into(),
                    });
                }
            }
        }

        tracing::info!(workers = count, "pool de isolates pronto");
        Ok(Self {
            id: pool_id,
            workers: handles.into(),
            next: Arc::new(AtomicUsize::new(0)),
            stream_buffer: limits.stream_buffer.max(1),
            cache: shared_cache,
            services,
        })
    }

    /// Onde o servidor liga as conexões WebSocket e a revogação de sessões
    /// (as ops do JS as alcançam por aqui).
    pub fn services(&self) -> &Arc<Services> {
        &self.services
    }

    pub fn size(&self) -> usize {
        self.workers.len()
    }

    /// Roda `future` na thread do isolate `index`, no mesmo event loop dele.
    ///
    /// Com poucas CPUs, o servidor HTTP roda aqui: a requisição nasce e
    /// termina na thread do isolate, sem troca de contexto entre threads. O JS
    /// e o HTTP daquela thread se revezam; enquanto um roda, o outro espera.
    pub fn spawn_on<F>(&self, index: usize, future: F) -> tokio::task::JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.workers[index].runtime.spawn(future)
    }

    /// Cache compartilhado com o código de servidor (ISR, `cache.set`).
    pub fn cache(&self) -> &Arc<cache::Cache> {
        &self.cache
    }

    /// Envia a renderização ao isolate menos carregado.
    pub async fn render(&self, input: RenderInput) -> Result<RenderStream, RuntimeError> {
        let (reply, rx) = mpsc::channel(self.stream_buffer);
        self.dispatch(Job {
            kind: JobKind::Render(input),
            reply,
            parent: traced_parent(),
        })
        .await?;
        Ok(RenderStream { rx, done: false })
    }

    /// Chama `name` no código de servidor e devolve o JSON da resposta.
    pub async fn invoke(
        &self,
        name: &str,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, RenderError> {
        let (reply, mut rx) = mpsc::channel(4);
        self.dispatch(Job {
            kind: JobKind::Invoke {
                name: name.to_owned(),
                payload,
            },
            reply,
            parent: traced_parent(),
        })
        .await
        .map_err(|e| RenderError(e.to_string()))?;

        let mut value = serde_json::Value::Null;
        loop {
            match rx.recv().await {
                Some(RenderEvent::Reply(json)) => {
                    value = serde_json::from_str(&json)
                        .map_err(|e| RenderError(format!("resposta inválida: {e}")))?;
                }
                Some(RenderEvent::End(Ok(()))) => return Ok(value),
                Some(RenderEvent::End(Err(error))) => return Err(error),
                Some(_) => {}
                None => return Err(RenderError("o isolate encerrou durante a chamada".into())),
            }
        }
    }

    async fn dispatch(&self, mut job: Job) -> Result<(), RuntimeError> {
        // Sem disputa não há ordenação, desempate atômico nem fallback.
        if let [only] = &*self.workers {
            return only
                .enqueue(job)
                .await
                .map_err(|_| RuntimeError::PoolClosed);
        }
        let count = self.workers.len();
        // Chamado da thread de um isolate deste pool (HTTP na thread do
        // isolate): fica no isolate local, a menos que ele esteja bem mais
        // ocupado que o menos ocupado. Mandar para outra thread custa quase
        // um render inteiro (24 → 47 µs na página leve): só compensa quando o
        // local está de fato atrasado (ex.: uma página pesada na frente).
        let local = worker::LOCAL_WORKER
            .with(std::cell::Cell::get)
            .filter(|&(pool, index)| pool == self.id && index < count)
            .map(|(_, index)| index);
        if let Some(local) = local {
            let mine = self.workers[local].load.load(Ordering::Relaxed);
            if mine < LOCAL_SLACK || mine <= self.least_load() + LOCAL_SLACK {
                let worker = &self.workers[local];
                match worker.enqueue(job).await {
                    Ok(()) => return Ok(()),
                    Err(returned) => job = returned,
                }
            }
        }

        // Começa de um índice rotativo para desempatar sem favorecer o isolate 0.
        let start = self.next.fetch_add(1, Ordering::Relaxed);
        let mut order: Vec<usize> = (0..count).map(|i| (start + i) % count).collect();
        order.sort_by_key(|&i| self.workers[i].load.load(Ordering::Relaxed));

        for index in order {
            let worker = &self.workers[index];
            match worker.enqueue(job).await {
                Ok(()) => return Ok(()),
                Err(returned) => job = returned,
            }
        }
        Err(RuntimeError::PoolClosed)
    }

    fn least_load(&self) -> usize {
        self.workers
            .iter()
            .map(|worker| worker.load.load(Ordering::Relaxed))
            .min()
            .unwrap_or(0)
    }
}

/// O span atual de quem chama o pool, se a telemetria estiver ligada. O
/// span da renderização no isolate nasce filho dele.
fn traced_parent() -> Option<tracing::Span> {
    if !oxact_telemetry::enabled() {
        return None;
    }
    let span = tracing::Span::current();
    (!span.is_none()).then_some(span)
}

/// Avalia o bundle de servidor e devolve um snapshot do V8 com tudo carregado.
///
/// O V8 só aceita um modo por processo: chame isto num processo que não sobe
/// isolates normais (o `oxact build` usa um subprocesso).
pub fn create_snapshot(server_bundle: String) -> Result<Vec<u8>, String> {
    apply_v8_flags();
    worker::snapshot(server_bundle)
}

/// Um provedor de criptografia para todo o processo (TLS do `fetch` e do
/// banco). Sem isso, duas dependências com provedores diferentes fazem o
/// rustls entrar em pânico no primeiro HTTPS.
pub fn install_crypto_provider() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

/// Flags extras do V8 via `OXACT_V8_FLAGS` (ex.: `--trace-gc`), para
/// diagnóstico. Precisam ser aplicadas antes de criar o primeiro isolate.
fn apply_v8_flags() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let Ok(flags) = std::env::var("OXACT_V8_FLAGS") else {
            return;
        };
        let mut args = vec![String::new()];
        args.extend(flags.split_whitespace().map(str::to_owned));
        let unknown = deno_core::v8_set_flags(args);
        if unknown.len() > 1 {
            tracing::warn!(?unknown, "flags do V8 não reconhecidas");
        }
    });
}

#[cfg(test)]
mod queue_tests {
    use super::*;

    #[tokio::test]
    async fn only_admitted_jobs_count_toward_load() {
        let (tx, rx) = mpsc::channel(1);
        let worker = WorkerHandle {
            tx,
            load: Arc::new(AtomicUsize::new(0)),
            runtime: tokio::runtime::Handle::current(),
        };
        let job = || Job {
            kind: JobKind::Render(RenderInput::default()),
            reply: mpsc::channel(1).0,
            parent: None,
        };
        assert!(worker.enqueue(job()).await.is_ok());
        {
            let mut waiting = std::pin::pin!(worker.enqueue(job()));
            assert!(futures::poll!(&mut waiting).is_pending());
        }
        assert_eq!(worker.load.load(Ordering::Relaxed), 1);
        drop(rx);
        assert!(worker.enqueue(job()).await.is_err());
        assert_eq!(worker.load.load(Ordering::Relaxed), 1);
    }
}
