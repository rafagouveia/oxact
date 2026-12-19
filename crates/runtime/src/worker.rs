//! Um isolate V8 por thread, cada um com seu event loop, e o watchdog que
//! interrompe JS preso.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak, mpsc as std_mpsc};
use std::time::{Duration, Instant as StdInstant};

use deno_core::{JsRuntime, ModuleSpecifier, PollEventLoopOptions, RuntimeOptions, v8};
use futures::FutureExt;
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::ops::{AfterReady, AfterRun, Inflight, Render, oxact_runtime};
use crate::{Job, JobKind, Limits, RenderError, RenderEvent, ServerSource, dev, web};
use oxact_telemetry::TARGET;
use tracing::field::Empty;

const SERVER_BUNDLE_SPECIFIER: &str = "oxact:server";

pub(crate) struct WorkerConfig {
    pub index: usize,
    /// Identifica o pool, para a preferência por isolate local não valer entre
    /// pools diferentes no mesmo processo.
    pub pool_id: usize,
    pub source: Arc<ServerSource>,
    pub limits: Arc<Limits>,
    pub allow_net: Arc<Vec<String>>,
    pub database: Option<Arc<oxact_db::Database>>,
    pub cache: Arc<crate::cache::Cache>,
    pub io: Option<tokio::runtime::Handle>,
    pub jobs: mpsc::Receiver<Job>,
    pub load: Arc<AtomicUsize>,
    pub watchdog: Watchdog,
    /// Prender a thread a uma CPU (um isolate por CPU).
    pub pin_thread: bool,
    /// WebSocket e revogação de sessões (preenchidos pelo servidor).
    pub services: Arc<crate::Services>,
}

/// Estado do isolate visto pelo watchdog (outra thread).
struct Shared {
    /// Instante (ms desde a criação do watchdog, +1) em que o JS começou a
    /// rodar sem devolver o controle; 0 = ocioso.
    busy_since: AtomicU64,
    handle: Mutex<Option<v8::IsolateHandle>>,
    /// O isolate foi interrompido e precisa ser recriado.
    poisoned: AtomicBool,
}

/// Uma thread que interrompe isolates presos em JS síncrono por mais de
/// `cpu_time`. Encerra sozinha quando o pool é descartado.
#[derive(Clone)]
pub(crate) struct Watchdog {
    epoch: StdInstant,
    entries: Arc<Mutex<Vec<Weak<Shared>>>>,
}

impl Watchdog {
    pub fn start(cpu_time: Duration) -> Self {
        let watchdog = Self {
            epoch: StdInstant::now(),
            entries: Arc::new(Mutex::new(Vec::new())),
        };
        let entries = Arc::downgrade(&watchdog.entries);
        let epoch = watchdog.epoch;
        let limit_ms = u64::try_from(cpu_time.as_millis()).unwrap_or(u64::MAX);
        let tick = (cpu_time / 10).clamp(Duration::from_millis(10), Duration::from_millis(100));

        let _ = std::thread::Builder::new()
            .name("oxact-watchdog".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(tick);
                    let Some(entries) = entries.upgrade() else {
                        break;
                    };
                    let now = elapsed_ms(epoch);
                    let mut entries = entries.lock().unwrap_or_else(|e| e.into_inner());
                    entries.retain(|weak| weak.strong_count() > 0);
                    for shared in entries.iter().filter_map(Weak::upgrade) {
                        let since = shared.busy_since.load(Ordering::Acquire);
                        if since != 0 && now.saturating_sub(since) > limit_ms {
                            let handle = shared.handle.lock().unwrap_or_else(|e| e.into_inner());
                            if let Some(handle) = handle.as_ref() {
                                shared.poisoned.store(true, Ordering::Release);
                                handle.terminate_execution();
                                tracing::error!(
                                    limit_ms,
                                    "JS preso sem devolver o controle: isolate interrompido"
                                );
                            }
                        }
                    }
                }
            });
        watchdog
    }

    fn register(&self) -> Arc<Shared> {
        let shared = Arc::new(Shared {
            busy_since: AtomicU64::new(0),
            handle: Mutex::new(None),
            poisoned: AtomicBool::new(false),
        });
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(Arc::downgrade(&shared));
        shared
    }

    fn now_ms(&self) -> u64 {
        elapsed_ms(self.epoch)
    }
}

fn elapsed_ms(epoch: StdInstant) -> u64 {
    u64::try_from(epoch.elapsed().as_millis())
        .unwrap_or(u64::MAX - 1)
        .saturating_add(1)
}

/// O que a thread do isolate devolve quando fica pronta: o runtime tokio dela,
/// onde o servidor HTTP pode rodar (ver `RenderPool::spawn_on`).
pub(crate) type Ready = Result<tokio::runtime::Handle, String>;

thread_local! {
    /// `(pool, isolate)` da thread atual, se ela for de um isolate.
    pub(crate) static LOCAL_WORKER: std::cell::Cell<Option<(usize, usize)>> =
        const { std::cell::Cell::new(None) };
}

/// Prende a thread do isolate `index` a uma CPU do conjunto permitido ao
/// processo (em ordem: núcleos físicos primeiro, na numeração usual do Linux).
/// Sem isso o kernel migra as threads entre CPUs e o cache esfria: +1–2% na
/// página leve com 8 threads. Só quando há um isolate por CPU (ver `pool`).
#[cfg(target_os = "linux")]
fn pin_thread(index: usize) {
    use nix::sched::{CpuSet, sched_getaffinity, sched_setaffinity};
    use nix::unistd::Pid;
    let Ok(set) = sched_getaffinity(Pid::from_raw(0)) else {
        return;
    };
    let allowed: Vec<usize> = (0..CpuSet::count())
        .filter(|&cpu| set.is_set(cpu).unwrap_or(false))
        .collect();
    if allowed.is_empty() {
        return;
    }
    let mut one = CpuSet::new();
    if one.set(allowed[index % allowed.len()]).is_ok() {
        let _ = sched_setaffinity(Pid::from_raw(0), &one);
    }
}

#[cfg(not(target_os = "linux"))]
fn pin_thread(_index: usize) {}

pub(crate) fn spawn(config: WorkerConfig) -> std_mpsc::Receiver<Ready> {
    let (ready_tx, ready_rx) = std_mpsc::channel();
    let index = config.index;

    let spawned = std::thread::Builder::new()
        .name(format!("oxact-js-{index}"))
        .spawn(move || {
            let tokio = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(error) => {
                    let _ = ready_tx.send(Err(error.to_string()));
                    return;
                }
            };
            LOCAL_WORKER.with(|local| local.set(Some((config.pool_id, index))));
            if config.pin_thread {
                pin_thread(index);
            }
            tokio.block_on(run(config, ready_tx));
        });

    if let Err(error) = spawned {
        let (tx, rx) = std_mpsc::channel();
        let _ = tx.send(Err(error.to_string()));
        return rx;
    }
    ready_rx
}

/// Um isolate pronto para renderizar.
struct Isolate {
    js: JsRuntime,
    render_fn: v8::Global<v8::Function>,
    invoke_fn: v8::Global<v8::Function>,
    run_immediates_fn: v8::Global<v8::Function>,
    run_after_fn: v8::Global<v8::Function>,
    shared: Arc<Shared>,
    /// Lotes de `after()` prontos (o laço tira daqui depois do boot).
    after_rx: Option<mpsc::UnboundedReceiver<AfterReady>>,
}

async fn run(mut config: WorkerConfig, ready: std_mpsc::Sender<Ready>) {
    let index = config.index;
    let mut isolate = match boot(&config).await {
        Ok(isolate) => isolate,
        Err(message) => {
            let _ = ready.send(Err(message));
            return;
        }
    };
    let _ = ready.send(Ok(tokio::runtime::Handle::current()));
    tracing::debug!(index, "isolate pronto");
    let mut after_rx = isolate.after_rx.take().expect("canal do after");

    let mut next_id: u32 = 0;
    // Há JS para assentar mesmo sem renderização ativa (ex.: reação a um
    // abort, ops pendentes de renderizações já encerradas).
    let mut pending_js = false;
    // Pool descartado: não aceita jobs novos, mas termina os que estão em
    // andamento (ex.: respostas ainda sendo enviadas durante o shutdown).
    let mut draining = false;
    let tick = tokio::time::sleep(TICK);
    tokio::pin!(tick);
    loop {
        if isolate.shared.poisoned.load(Ordering::Acquire) {
            fail_all(
                &mut isolate.js,
                "o isolate foi interrompido (tempo de CPU ou memória)",
            );
            tracing::warn!(index, "recriando isolate");
            // O V8 exige descartar o isolate antigo antes de criar outro na
            // mesma thread.
            drop(isolate);
            isolate = match boot(&config).await {
                Ok(isolate) => isolate,
                Err(message) => {
                    tracing::error!(index, %message, "não foi possível recriar o isolate");
                    return;
                }
            };
            after_rx = isolate.after_rx.take().expect("canal do after");
            pending_js = false;
        }

        let (inflight, afters_running, afters_pending) = {
            let state = isolate.js.op_state();
            let state = state.borrow();
            let inflight = state.borrow::<Inflight>();
            (
                inflight.renders.len(),
                inflight.afters.len(),
                inflight.after_pending,
            )
        };

        if draining && inflight == 0 && !pending_js && afters_pending == 0 {
            break;
        }
        let busy = inflight > 0 || afters_running > 0;

        tokio::select! {
            job = config.jobs.recv(), if !draining && inflight < config.limits.max_inflight_per_isolate => {
                match job {
                    Some(job) => {
                        start_render(&mut isolate, &config, &mut next_id, job);
                        pending_js = true;
                    }
                    None => draining = true,
                }
            }
            // Só com lote esperando a resposta terminar: sondar o canal em
            // toda volta do laço custava na página leve.
            Some((scope, parent)) = after_rx.recv(), if afters_pending > afters_running => {
                run_after(&mut isolate, &config, scope, parent);
                pending_js = true;
            }
            result = poll_event_loop(&mut isolate, &config.watchdog), if busy || pending_js => {
                match result {
                    // Nada mais pendente no isolate.
                    Ok(()) => {
                        pending_js = false;
                        if inflight > 0 {
                            fail_all(&mut isolate.js, "a renderização parou sem concluir");
                        }
                        if afters_running > 0 {
                            expire_afters(&mut isolate, true);
                        }
                    }
                    Err(error) => {
                        fail_all(&mut isolate.js, &error);
                        pending_js = false;
                    }
                }
            }
            // Um tique só, com renderizações ativas: tempo esgotado e cliente
            // desconectado. Um timer novo e o menor prazo a cada volta do laço
            // custavam ~5% na página leve.
            () = &mut tick, if busy => {
                expire(&mut isolate);
                abort_disconnected(&mut isolate);
                expire_afters(&mut isolate, false);
                tick.as_mut().reset(Instant::now() + TICK);
                pending_js = true;
            }
        }
    }
    tracing::debug!(index, "isolate encerrado");
}

/// Roda o event loop marcando o isolate como ocupado durante cada poll, para
/// o watchdog medir o tempo de JS síncrono.
async fn poll_event_loop(isolate: &mut Isolate, watchdog: &Watchdog) -> Result<(), String> {
    let shared = Arc::clone(&isolate.shared);
    std::future::poll_fn(|cx| {
        shared
            .busy_since
            .store(watchdog.now_ms(), Ordering::Release);
        let result = isolate
            .js
            .poll_event_loop(cx, PollEventLoopOptions::default());
        shared.busy_since.store(0, Ordering::Release);
        result
    })
    .await
    .map_err(|error| error.to_string())
}

/// Extensões em ordem fixa: o snapshot só restaura com a mesma lista.
fn extensions(load: Arc<AtomicUsize>, services: Arc<crate::Services>) -> Vec<deno_core::Extension> {
    let mut extensions = vec![
        deno_webidl::deno_webidl::init(),
        deno_web::deno_web::init(
            Arc::new(deno_web::BlobStore::default()),
            None,
            false,
            deno_web::InMemoryBroadcastChannel::default(),
        ),
    ];
    extensions.extend(web::extensions());
    extensions.push(oxact_runtime::init(load));
    extensions.push(crate::services::oxact_services::init(services));
    extensions
}

async fn evaluate_main(js: &mut JsRuntime, specifier: &str, code: String) -> Result<(), String> {
    let specifier = ModuleSpecifier::parse(specifier).map_err(|e| e.to_string())?;
    let module = js
        .load_main_es_module_from_code(&specifier, code)
        .await
        .map_err(|e| e.to_string())?;
    let evaluation = js.mod_evaluate(module);
    js.run_event_loop(PollEventLoopOptions::default())
        .await
        .map_err(|e| e.to_string())?;
    evaluation.await.map_err(|e| e.to_string())
}

fn check_handler(js: &mut JsRuntime) -> Result<(), String> {
    js.execute_script(
        "<oxact:check>",
        "if (typeof globalThis.__oxact_handler !== 'function') \
         throw new Error('o código de servidor não chamou defineServer()');",
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

pub(crate) fn snapshot(bundle: String) -> Result<Vec<u8>, String> {
    let tokio = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let _guard = tokio.enter();
    let mut js = deno_core::JsRuntimeForSnapshot::try_new(RuntimeOptions {
        extensions: extensions(Arc::new(AtomicUsize::new(0)), Arc::default()),
        ..Default::default()
    })
    .map_err(|e| e.to_string())?;
    // Objetos Intl criados ao avaliar o bundle viram preguiçosos: o snapshot
    // não serializa os objetos ICU por trás deles.
    js.execute_script("<oxact:snapshot>", "globalThis.__oxact_lazy_intl(true);")
        .map_err(|e| e.to_string())?;
    tokio.block_on(evaluate_main(&mut js, SERVER_BUNDLE_SPECIFIER, bundle))?;
    js.execute_script("<oxact:snapshot>", "globalThis.__oxact_lazy_intl(false);")
        .map_err(|e| e.to_string())?;
    check_handler(&mut js)?;
    Ok(js.snapshot().into_vec())
}

async fn boot(config: &WorkerConfig) -> Result<Isolate, String> {
    let mut extensions = extensions(Arc::clone(&config.load), Arc::clone(&config.services));

    let mut startup_snapshot = None;
    let mut main = None;
    let mut module_loader = None;
    match config.source.as_ref() {
        ServerSource::Bundle(bundle) => {
            main = Some((SERVER_BUNDLE_SPECIFIER.to_owned(), bundle.clone()))
        }
        ServerSource::Snapshot(bytes) => startup_snapshot = Some(leak_snapshot(bytes)),
        ServerSource::Dev(dev_source) => {
            // A extensão de dev só existe neste modo: em produção a op de
            // acesso ao Vite nem é registrada.
            extensions.push(dev::oxact_dev::init(dev_source.vite_origin.clone()));
            let (specifier, code, loader) = dev::main_module(dev_source)?;
            main = Some((specifier, code));
            module_loader = Some(loader);
        }
    }

    let max_heap = config.limits.max_heap_bytes;
    let mut js = JsRuntime::try_new(RuntimeOptions {
        extensions,
        module_loader,
        startup_snapshot,
        create_params: Some(v8::CreateParams::default().heap_limits(0, max_heap)),
        ..Default::default()
    })
    .map_err(|e| format!("não foi possível criar o isolate: {e}"))?;

    // Esconde as APIs internas do deno_core antes de qualquer código do app.
    hide_internals(&mut js)?;

    web::install_permissions(&mut js.op_state().borrow_mut(), &config.allow_net)?;
    js.op_state().borrow_mut().put(crate::data::DbState {
        db: config.database.clone(),
        io: config.io.clone(),
    });
    js.op_state().borrow_mut().put(Arc::clone(&config.cache));

    let shared = config.watchdog.register();
    let handle = js.v8_isolate().thread_safe_handle();
    *shared.handle.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle.clone());
    {
        let shared = Arc::clone(&shared);
        js.add_near_heap_limit_callback(move |current, _initial| {
            // Interrompe o JS e dá folga para ele desempilhar sem derrubar o
            // processo; o isolate é recriado em seguida.
            shared.poisoned.store(true, Ordering::Release);
            handle.terminate_execution();
            tracing::error!(
                limit = max_heap,
                "limite de heap atingido: isolate interrompido"
            );
            current.saturating_mul(2)
        });
    }

    if let Some((specifier, code)) = main {
        evaluate_main(&mut js, &specifier, code).await?;
    }
    check_handler(&mut js)?;

    let render_fn = global_function(&mut js, "__oxact_render")?;
    let invoke_fn = global_function(&mut js, "__oxact_invoke")?;
    let run_immediates_fn = global_function(&mut js, "__oxact_run_immediates")?;
    let run_after_fn = global_function(&mut js, "__oxact_run_after")?;
    let (after_tx, after_rx) = mpsc::unbounded_channel();
    js.op_state()
        .borrow_mut()
        .borrow_mut::<Inflight>()
        .after_ready = Some(after_tx);
    Ok(Isolate {
        js,
        render_fn,
        invoke_fn,
        run_immediates_fn,
        run_after_fn,
        shared,
        after_rx: Some(after_rx),
    })
}

fn hide_internals(js: &mut JsRuntime) -> Result<(), String> {
    js.execute_script(
        "<oxact:hide-internals>",
        "delete globalThis.Deno; delete globalThis.__bootstrap;",
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// O V8 exige `&'static [u8]`: o snapshot é vazado uma vez por processo.
fn leak_snapshot(bytes: &Arc<[u8]>) -> &'static [u8] {
    static LEAKED: std::sync::OnceLock<(usize, &'static [u8])> = std::sync::OnceLock::new();
    let (ptr, leaked) = LEAKED.get_or_init(|| {
        let leaked: &'static [u8] = Box::leak(bytes.to_vec().into_boxed_slice());
        (bytes.as_ptr() as usize, leaked)
    });
    debug_assert_eq!(*ptr, bytes.as_ptr() as usize, "um snapshot por processo");
    leaked
}

fn global_function(js: &mut JsRuntime, name: &str) -> Result<v8::Global<v8::Function>, String> {
    deno_core::scope!(scope, js);
    let global = scope.get_current_context().global(scope);
    let key = v8::String::new(scope, name).ok_or("nome inválido")?;
    let value = global
        .get(scope, key.into())
        .ok_or_else(|| format!("{name} ausente"))?;
    let function = v8::Local::<v8::Function>::try_from(value)
        .map_err(|_| format!("{name} não é uma função"))?;
    Ok(v8::Global::new(scope, function))
}

enum JobFunction {
    Render,
    Invoke,
}

fn start_render(isolate: &mut Isolate, config: &WorkerConfig, next_id: &mut u32, mut job: Job) {
    let id = *next_id;
    *next_id = next_id.wrapping_add(1);
    let job_function = match job.kind {
        JobKind::Render(_) => JobFunction::Render,
        JobKind::Invoke { .. } => JobFunction::Invoke,
    };

    // Corpo e headers vão como argumentos à parte: sem escapar nem
    // interpretar JSON, e o JS só lê os headers se alguém os pedir.
    let (body, timeout, headers) = match &mut job.kind {
        JobKind::Render(input) => (
            input.body.take(),
            input.timeout,
            std::mem::take(&mut input.headers),
        ),
        JobKind::Invoke { .. } => (None, None, String::new()),
    };
    // Entradas como texto JSON (ver `__oxact_render` no bootstrap.js):
    // serde_json::Value pelo serde_v8 quebra com o `arbitrary_precision`.
    let texts = match &job.kind {
        JobKind::Render(input) => serde_json::to_string(input).map(|t| (None, t)),
        JobKind::Invoke { name, payload } => {
            serde_json::to_string(payload).map(|t| (Some(name.clone()), t))
        }
    }
    .map_err(|e| e.to_string());
    let args = texts.and_then(|(name, json)| {
        let js = &mut isolate.js;
        deno_core::scope!(scope, js);
        let id_value: v8::Local<v8::Value> = v8::Integer::new_from_unsigned(scope, id).into();
        let mut values = vec![v8::Global::new(scope, id_value)];
        if let Some(name) = name {
            let name = v8::String::new(scope, &name).ok_or("nome grande demais")?;
            values.push(v8::Global::new(scope, v8::Local::<v8::Value>::from(name)));
        }
        let json = v8::String::new(scope, &json).ok_or("entrada grande demais")?;
        values.push(v8::Global::new(scope, v8::Local::<v8::Value>::from(json)));
        // Corpo da requisição (route handlers): um `Uint8Array` com a cópia.
        if body.is_some() || !headers.is_empty() {
            let body: v8::Local<v8::Value> = match body {
                Some(body) => {
                    let len = body.len();
                    let store =
                        v8::ArrayBuffer::new_backing_store_from_vec(body.to_vec()).make_shared();
                    let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
                    v8::Uint8Array::new(scope, buffer, 0, len)
                        .ok_or("corpo grande demais")?
                        .into()
                }
                None => v8::undefined(scope).into(),
            };
            values.push(v8::Global::new(scope, body));
        }
        if !headers.is_empty() {
            let headers = v8::String::new(scope, &headers).ok_or("headers grandes demais")?;
            values.push(v8::Global::new(
                scope,
                v8::Local::<v8::Value>::from(headers),
            ));
        }
        Ok::<_, String>(values)
    });
    let args = match args {
        Ok(args) => args,
        Err(message) => {
            config.load.fetch_sub(1, Ordering::Relaxed);
            let _ = job
                .reply
                .try_send(RenderEvent::End(Err(RenderError(message))));
            return;
        }
    };

    let span = job
        .parent
        .as_ref()
        .map(|parent| render_span(parent, &job.kind, config.index));
    {
        let state = isolate.js.op_state();
        let mut state = state.borrow_mut();
        state.borrow_mut::<Inflight>().renders.insert(
            id,
            Render {
                tx: job.reply,
                deadline: Instant::now() + timeout.unwrap_or(config.limits.render_timeout),
                span,
                after: false,
            },
        );
    }

    isolate
        .shared
        .busy_since
        .store(config.watchdog.now_ms(), Ordering::Release);
    let function = match job_function {
        JobFunction::Render => &isolate.render_fn,
        JobFunction::Invoke => &isolate.invoke_fn,
    };
    let call = isolate.js.call_with_args(function, &args);
    // Roda já os microtasks e os immediates: o render de uma página sem
    // Suspense pendente termina aqui. Sem isso, vários jobs aceitos antes da
    // próxima volta do event loop ficavam vivos juntos (o `setTimeout(fn, 0)`
    // que o React agenda em cada render segura o request inteiro), e cada
    // scavenge do GC copiava e promovia o estado de todos: 1,2–4 ms por coleta
    // em vez de 0,06, e a página leve caía ~25% depois de uma carga pesada.
    {
        let js = &mut isolate.js;
        deno_core::scope!(scope, js);
        scope.perform_microtask_checkpoint();
    }
    // Síncrono: a função não devolve promise.
    let _ = isolate
        .js
        .call_with_args(&isolate.run_immediates_fn, &[])
        .now_or_never();
    {
        let js = &mut isolate.js;
        deno_core::scope!(scope, js);
        scope.perform_microtask_checkpoint();
    }
    isolate.shared.busy_since.store(0, Ordering::Release);

    // O handler é assíncrono e reporta o resultado pelas ops; só um erro
    // síncrono (ex.: isolate interrompido) aparece aqui.
    if let Some(Err(error)) = call.now_or_never() {
        finish(&mut isolate.js, id, Err(RenderError(error.to_string())));
    }
}

/// Span do trabalho no isolate, filho do span de quem pediu (a requisição).
fn render_span(parent: &tracing::Span, kind: &JobKind, index: usize) -> tracing::Span {
    match kind {
        JobKind::Render(input) => {
            let path = input.url.split('?').next().unwrap_or(&input.url);
            // `flight`: só o Flight (navegação no modo RSC). Uma página RSC
            // que sai em HTML (Flight + HTML) é marcada pelo JS
            // (`host.traceRender`, ver `op_rr_trace_render`).
            let (name, render_kind) = match (input.method.is_some(), input.kind) {
                (true, _) => ("handler", "handler"),
                (false, Some("flight")) => ("render flight", "flight"),
                (false, _) => ("render", "html"),
            };
            tracing::info_span!(
                target: TARGET,
                parent: parent,
                "render",
                otel.name = name,
                url.path = path,
                oxact.render.kind = render_kind,
                oxact.isolate = index,
                otel.status_code = Empty,
                otel.status_description = Empty,
            )
        }
        JobKind::Invoke { name, payload } => {
            let label = match payload.get("id").and_then(serde_json::Value::as_str) {
                Some(id) if name == "oxact:action" => format!("js action {id}"),
                _ => format!("js {name}"),
            };
            tracing::info_span!(
                target: TARGET,
                parent: parent,
                "invoke",
                otel.name = %label,
                oxact.invoke = name.as_str(),
                oxact.isolate = index,
                otel.status_code = Empty,
                otel.status_description = Empty,
            )
        }
    }
}

/// Roda no JS o lote de `after()` da requisição `scope`: a resposta dela já
/// saiu inteira. O lote ganha um prazo (`Limits::after_timeout`); o JS
/// síncrono continua sob o watchdog (`cpu_time`).
fn run_after(
    isolate: &mut Isolate,
    config: &WorkerConfig,
    scope: u32,
    parent: Option<oxact_telemetry::Parent>,
) {
    let run = {
        let state = isolate.js.op_state();
        let mut state = state.borrow_mut();
        let inflight = state.borrow_mut::<Inflight>();
        if inflight.afters.len() >= config.limits.max_after_per_isolate {
            inflight.after_pending = inflight.after_pending.saturating_sub(1);
            tracing::warn!(
                limite = config.limits.max_after_per_isolate,
                "after(): lotes demais neste isolate; este foi descartado"
            );
            drop(state);
            let _ = isolate.js.execute_script(
                "<oxact:after>",
                format!("globalThis.__oxact_after_abort({scope});"),
            );
            return;
        }
        inflight.next_after = inflight.next_after.wrapping_add(1);
        let run = inflight.next_after;
        let span = parent.map(|parent| {
            let span = tracing::info_span!(
                target: TARGET,
                parent: None,
                "after",
                otel.name = "after",
                otel.status_code = Empty,
                otel.status_description = Empty,
            );
            oxact_telemetry::adopt(&span, &parent);
            span
        });
        inflight.afters.insert(
            run,
            AfterRun {
                scope,
                deadline: Instant::now() + config.limits.after_timeout,
                span,
            },
        );
        run
    };
    isolate
        .shared
        .busy_since
        .store(config.watchdog.now_ms(), Ordering::Release);
    let args = {
        let js = &mut isolate.js;
        deno_core::scope!(scope_, js);
        let a: v8::Local<v8::Value> = v8::Integer::new_from_unsigned(scope_, scope).into();
        let b: v8::Local<v8::Value> = v8::Integer::new_from_unsigned(scope_, run).into();
        vec![v8::Global::new(scope_, a), v8::Global::new(scope_, b)]
    };
    let call = isolate.js.call_with_args(&isolate.run_after_fn, &args);
    {
        let js = &mut isolate.js;
        deno_core::scope!(scope_, js);
        scope_.perform_microtask_checkpoint();
    }
    isolate.shared.busy_since.store(0, Ordering::Release);
    if let Some(Err(error)) = call.now_or_never() {
        let message = error.to_string();
        let done = isolate
            .js
            .op_state()
            .borrow_mut()
            .borrow_mut::<Inflight>()
            .after_done(run);
        tracing::error!(error = %message, "after() falhou");
        if let Some(span) = done.and_then(|run| run.span) {
            oxact_telemetry::record_error(&span, &message);
        }
    }
}

/// Lotes de `after()` que estouraram o prazo (ou, com `all`, todos: o event
/// loop esvaziou e nada mais vai resolvê-los) deixam de contar.
fn expire_afters(isolate: &mut Isolate, all: bool) {
    let now = Instant::now();
    let expired: Vec<(u32, AfterRun)> = {
        let state = isolate.js.op_state();
        let mut state = state.borrow_mut();
        let inflight = state.borrow_mut::<Inflight>();
        let ids: Vec<u32> = inflight
            .afters
            .iter()
            .filter(|(_, run)| all || run.deadline <= now)
            .map(|(&id, _)| id)
            .collect();
        ids.into_iter()
            .filter_map(|id| inflight.after_done(id).map(|run| (id, run)))
            .collect()
    };
    for (_, run) in expired {
        let message = if all {
            "after(): o lote parou sem concluir"
        } else {
            "after(): tempo esgotado; o isolate não espera mais por este lote"
        };
        tracing::warn!(requisicao = run.scope, "{message}");
        if let Some(span) = &run.span {
            oxact_telemetry::record_error(span, message);
        }
        let _ = isolate.js.execute_script(
            "<oxact:after>",
            format!("globalThis.__oxact_after_abort({});", run.scope),
        );
    }
}

/// Encerra por tempo as renderizações vencidas e avisa o JS para abortá-las.
fn expire(isolate: &mut Isolate) {
    let now = Instant::now();
    let expired: Vec<u32> = {
        let state = isolate.js.op_state();
        let state = state.borrow();
        state
            .borrow::<Inflight>()
            .renders
            .iter()
            .filter(|(_, render)| render.deadline <= now)
            .map(|(&id, _)| id)
            .collect()
    };
    for id in expired {
        finish(
            &mut isolate.js,
            id,
            Err(RenderError("tempo da renderização esgotado".into())),
        );
        let _ = isolate.js.execute_script(
            "<oxact:abort>",
            format!("globalThis.__oxact_abort({id}, true);"),
        );
    }
}

/// Intervalo das checagens de tempo esgotado e de cliente desconectado. Não
/// custa nada por requisição (uma promise por requisição para isso pesava no
/// GC); o fim de tempo fica com até 50 ms de folga.
const TICK: Duration = Duration::from_millis(50);

/// Aborta no JS as renderizações cujo cliente foi embora (o lado HTTP soltou
/// o receptor antes do fim). Um envio que falha já interrompe o streaming;
/// isto cobre quem ainda espera dados, antes do primeiro pedaço.
fn abort_disconnected(isolate: &mut Isolate) {
    let gone: Vec<u32> = {
        let state = isolate.js.op_state();
        let state = state.borrow();
        state
            .borrow::<Inflight>()
            .renders
            .iter()
            .filter(|(_, render)| render.tx.is_closed())
            .map(|(&id, _)| id)
            .collect()
    };
    for id in gone {
        finish(
            &mut isolate.js,
            id,
            Err(RenderError("cliente desconectou".into())),
        );
        let _ = isolate.js.execute_script(
            "<oxact:abort>",
            format!("globalThis.__oxact_abort({id}, false);"),
        );
    }
}

fn finish(js: &mut JsRuntime, id: u32, result: Result<(), RenderError>) {
    js.op_state()
        .borrow_mut()
        .borrow_mut::<Inflight>()
        .finish(id, result);
}

fn fail_all(js: &mut JsRuntime, message: &str) {
    let ids: Vec<u32> = js
        .op_state()
        .borrow()
        .borrow::<Inflight>()
        .renders
        .keys()
        .copied()
        .collect();
    for id in ids {
        finish(js, id, Err(RenderError(message.to_owned())));
    }
}
