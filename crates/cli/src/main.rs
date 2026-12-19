mod assets;
mod build;
mod migrate;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;

use clap::parser::ValueSource;
use clap::{ArgMatches, Args, CommandFactory, FromArgMatches, Parser, Subcommand};
use oxact_server::{
    AppSource, CacheOptions, Cidr, Compression, CspMode, DevConfig, ExplicitHttp, FrameOptions,
    HttpOptions, SecurityConfig, SecurityHeaders, ServerConfig, StoreKind,
};

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[derive(Parser)]
#[command(name = "oxact", version, about = "Framework React com runtime em Rust")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

// Analisado uma vez na partida: o tamanho da variante `Start` não importa.
#[allow(clippy::large_enum_variant)]
#[derive(Subcommand)]
enum Command {
    /// Serve um build de produção.
    Start {
        /// Pasta `dist/` gerada pelo build da aplicação.
        #[arg(long, default_value = "dist")]
        dist: PathBuf,
        #[command(flatten)]
        serve: ServeArgs,
    },
    /// Servidor de desenvolvimento com HMR.
    Dev {
        /// Pasta da aplicação.
        #[arg(long, default_value = ".")]
        app: PathBuf,
        #[arg(long, default_value_t = 3000)]
        port: u16,
        #[arg(long, default_value_t = IpAddr::V4(Ipv4Addr::LOCALHOST))]
        host: IpAddr,
        /// Porta interna do Vite (padrão: uma porta livre, para rodar vários
        /// projetos ao mesmo tempo).
        #[arg(long)]
        vite_port: Option<u16>,
        #[arg(long, default_value = "/@oxact/entry-client")]
        client_entry: String,
        #[arg(long, default_value = "/@oxact/entry-server")]
        server_entry: String,
        /// Hosts que o `fetch` do servidor pode acessar, separados por vírgula
        /// (`*` libera tudo). Padrão: nenhum.
        #[arg(long, env = "OXACT_ALLOW_NET", value_delimiter = ',')]
        allow_net: Vec<String>,
        /// Segredo das sessões (32+ caracteres).
        #[arg(long, env = "OXACT_SECRET", hide_env_values = true)]
        secret: Option<String>,
        /// Banco: `postgres://`, `sqlite:arquivo.db` ou `mysql://`.
        #[arg(long, env = "DATABASE_URL", hide_env_values = true)]
        database_url: Option<String>,
    },
    /// Build de produção: Vite, snapshot do V8, assets pré-comprimidos e,
    /// com `--binary`, um executável único com o app embutido.
    Build {
        /// Pasta da aplicação.
        #[arg(long, default_value = ".")]
        app: PathBuf,
        /// Gera um executável com tudo embutido neste caminho.
        #[arg(long)]
        binary: Option<PathBuf>,
        /// Usa o `dist/` existente em vez de rodar o Vite.
        #[arg(long)]
        skip_vite: bool,
        /// Experimental: empacota sem Node, com o Rolldown embutido (exige o
        /// binário compilado com `--features native`).
        #[arg(long, conflicts_with = "skip_vite")]
        native: bool,
        /// Relatório do peso de cada rota (JS, CSS, fontes e imagens), no
        /// terminal e em `dist/analyze.html`.
        #[arg(long)]
        analyze: bool,
        /// Rota acima do orçamento vira erro, não aviso.
        #[arg(long, env = "OXACT_STRICT_BUDGETS")]
        strict_budgets: bool,
        /// Exporta um site estático nesta pasta (como o `output: 'export'`
        /// do Next). Falha se alguma rota precisar de servidor.
        #[arg(long = "static", value_name = "PASTA", conflicts_with = "binary")]
        static_dir: Option<PathBuf>,
        /// Pré-renderiza também as URLs de um `warm.json` (as mais acessadas
        /// em produção, gravadas pelo `server.warm`): as cacheáveis (ISR)
        /// entram no executável e o primeiro acesso já é HIT.
        #[arg(long, value_name = "WARM_JSON", conflicts_with = "static_dir")]
        warm: Option<PathBuf>,
    },
    /// Migra um app Next.js (App Router): relatório e diff; `--write` aplica.
    /// Roda o codemod `@oxact/migrate` no Node.
    #[command(disable_help_flag = true)]
    Migrate {
        /// Pasta do app Next e opções do codemod (`--write`, `--out`, `--rsc`...).
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Interno: gera o snapshot do V8 (processo separado; ver ADR-0002).
    #[command(name = "__snapshot", hide = true)]
    Snapshot { bundle: PathBuf, out: PathBuf },
    /// Interno: dimensões e placeholder de uma imagem (plugin do Vite).
    #[command(name = "__image-meta", hide = true)]
    ImageMeta { file: PathBuf },
}

/// Opções de `start` e do executável embutido.
#[derive(Args)]
struct ServeArgs {
    #[arg(long, env = "PORT", default_value_t = 3000)]
    port: u16,
    #[arg(long, env = "HOST", default_value_t = IpAddr::V4(Ipv4Addr::LOCALHOST))]
    host: IpAddr,
    /// Quantidade de isolates V8 (padrão: núcleos disponíveis).
    #[arg(long, env = "OXACT_WORKERS")]
    workers: Option<usize>,
    /// Hosts que o `fetch` do servidor pode acessar, separados por vírgula
    /// (`*` libera tudo). Padrão: nenhum.
    #[arg(long, env = "OXACT_ALLOW_NET", value_delimiter = ',')]
    allow_net: Vec<String>,
    /// Segredo das sessões (32+ caracteres).
    #[arg(long, env = "OXACT_SECRET", hide_env_values = true)]
    secret: Option<String>,
    /// Segredos anteriores, separados por vírgula: só verificam sessões, para
    /// trocar o `OXACT_SECRET` sem derrubar quem está logado.
    #[arg(
        long,
        env = "OXACT_PREVIOUS_SECRETS",
        hide_env_values = true,
        value_delimiter = ','
    )]
    previous_secrets: Vec<String>,
    /// Tempo de vida da sessão, em segundos (padrão: 7 dias).
    #[arg(long, env = "OXACT_SESSION_MAX_AGE")]
    session_max_age: Option<i64>,
    /// Renova o cookie de sessão quando ele passa da metade da vida.
    #[arg(long, env = "OXACT_SESSION_SLIDING")]
    session_sliding: bool,
    /// Cookies sem `Secure` (apenas para HTTP sem TLS, ex.: rede local).
    #[arg(long)]
    insecure_cookies: bool,
    /// Banco: `postgres://`, `sqlite:arquivo.db` ou `mysql://`.
    #[arg(long, env = "DATABASE_URL", hide_env_values = true)]
    database_url: Option<String>,
    /// HTTP: `shared` (servidor separado), `isolates` (ADR-0012) ou `auto`.
    /// No modo automático, usa o servidor separado no Windows e, fora do
    /// Linux, quando há mais de um isolate. O modo isolates é indisponível no Windows.
    #[arg(long, env = "OXACT_HTTP", default_value = "auto")]
    http: HttpMode,
    /// Proxies (CIDR ou IP, separados por vírgula) cujo `X-Forwarded-For` vale
    /// para o IP do cliente (rate limit). Sem isto o header é ignorado.
    #[arg(long, env = "OXACT_TRUSTED_PROXIES", value_delimiter = ',')]
    trusted_proxies: Vec<Cidr>,
    /// Compressão do HTML renderizado (brotli, zstd ou gzip, em streaming).
    /// Desligue se uma CDN ou proxy na frente já comprime.
    #[arg(long, env = "OXACT_COMPRESSION", default_value = "on")]
    compression: Switch,
    /// Respostas completas menores que isso (bytes) saem sem compressão.
    #[arg(long, env = "OXACT_COMPRESSION_MIN_BYTES", default_value_t = 1024)]
    compression_min_bytes: usize,
    /// Content-Security-Policy com nonce por resposta: `strict` (bloqueia),
    /// `report-only` (só avisa no console) ou `off`.
    #[arg(long, env = "OXACT_CSP", default_value = "strict")]
    csp: CspMode,
    /// Política própria no lugar da padrão; `{nonce}` vira o nonce da resposta.
    #[arg(long, env = "OXACT_CSP_POLICY")]
    csp_policy: Option<String>,
    /// Quem pode pôr as páginas num iframe: `sameorigin`, `deny` ou `off`.
    #[arg(long, env = "OXACT_FRAME_OPTIONS", default_value = "sameorigin")]
    frame_options: FrameOptions,
    /// Envia `Strict-Transport-Security` com este `max-age` (segundos). Só com
    /// HTTPS em todo o domínio: o navegador recusa HTTP por esse tempo.
    #[arg(long, env = "OXACT_HSTS")]
    hsts: Option<u64>,
    /// Rate limit por IP em todas as rotas, menos os arquivos estáticos
    /// (`<máximo>/<segundos>`, ex.: `300/60`). Padrão: desligado.
    #[arg(long, env = "OXACT_RATE_LIMIT", value_parser = oxact_server::options::parse_quota)]
    rate_limit: Option<oxact_server::Quota>,
    /// Log de acesso: `json` escreve uma linha JSON por requisição na saída
    /// padrão (IP resolvido pelos proxies confiáveis). Padrão: `off`.
    #[arg(long, env = "OXACT_ACCESS_LOG", default_value = "off")]
    access_log: AccessLog,
    /// Cache compartilhado (`cache.set`, tags e ISR): `memory`, `redis` ou
    /// `disk`. Padrão: a config; sem ela, `redis` com `REDIS_URL`, `disk`
    /// com `--cache-dir`, senão `memory`.
    #[arg(long, env = "OXACT_CACHE_STORE")]
    cache_store: Option<StoreKind>,
    /// Redis do cache compartilhado (`redis://` ou `rediss://`).
    #[arg(long, env = "REDIS_URL", hide_env_values = true)]
    redis_url: Option<String>,
    /// Pasta do cache em disco (ISR persistente entre restarts).
    #[arg(long, env = "OXACT_CACHE_DIR")]
    cache_dir: Option<PathBuf>,
    /// Limite do cache em memória (bytes). Padrão: 256 MiB.
    #[arg(long, env = "OXACT_CACHE_MAX_MEMORY")]
    cache_max_memory: Option<u64>,
    /// Restart sem downtime: assume os sockets da instância no ar (se houver)
    /// e passa a atender o próximo handoff. O mesmo comando em todo deploy.
    #[arg(long, env = "OXACT_HANDOFF")]
    handoff: bool,
    /// Socket de controle do handoff (padrão com `--handoff`:
    /// `$TMPDIR/oxact-<porta>.sock`).
    #[arg(long, env = "OXACT_HANDOFF_SOCKET")]
    handoff_socket: Option<PathBuf>,
    /// Tarefas de `app/cron/`. Desligue nas réplicas que não devem rodá-las.
    #[arg(long, env = "OXACT_CRON", default_value = "on")]
    cron: Switch,
    /// Pasta de locks do cron: com várias réplicas, cada horário roda numa só.
    #[arg(long, env = "OXACT_CRON_LOCK")]
    cron_lock: Option<PathBuf>,
}

#[derive(Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
enum AccessLog {
    Off,
    Json,
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum HttpMode {
    Auto,
    Shared,
    Isolates,
}

#[derive(Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
enum Switch {
    On,
    Off,
}

/// Executável gerado por `oxact build --binary`: só serve o app.
#[derive(Parser)]
#[command(about = "App oxact (servidor de produção embutido)", version)]
struct EmbeddedCli {
    #[command(flatten)]
    serve: ServeArgs,
}

/// Logs, a camada do MCP do `oxact dev` e, se configurado, OpenTelemetry
/// (`OTEL_EXPORTER_OTLP_ENDPOINT` ou a seção `telemetry` da config). O guard
/// envia o que falta ao encerrar.
fn telemetry(config_json: Option<&str>) -> oxact_telemetry::Guard {
    use tracing_subscriber::Layer as _;
    let settings = config_json
        .and_then(oxact_telemetry::Settings::from_config_json)
        .unwrap_or_default();
    // O MCP guarda os últimos logs e erros (inclusive o `console` do V8).
    let devtools = oxact_server::devtools::layer()
        .with_filter(oxact_server::devtools::filter())
        .boxed();
    oxact_telemetry::init(&settings, vec![devtools])
}

fn main() -> anyhow::Result<()> {
    // App embutido: o executável é o próprio servidor do app.
    if let Some(bundle) = oxact_bundle::read_embedded()? {
        let _telemetry = telemetry(bundle.config.as_deref());
        let matches = EmbeddedCli::command().get_matches();
        let args = EmbeddedCli::from_arg_matches(&matches)?;
        return serve(
            AppSource::Embedded(bundle),
            args.serve,
            explicit_http(&matches),
        );
    }

    let matches = Cli::command().get_matches();
    let command = Cli::from_arg_matches(&matches)?.command;
    // A config avaliada no build traz a seção `telemetry` (só no `start`).
    let config_json = match &command {
        Command::Start { dist, .. } => std::fs::read_to_string(dist.join("server/oxact.json")).ok(),
        _ => None,
    };
    let _telemetry = telemetry(config_json.as_deref());
    match command {
        Command::Start { dist, serve: args } => {
            let explicit = matches
                .subcommand_matches("start")
                .map(explicit_http)
                .unwrap_or_default();
            serve(AppSource::Dist(dist), args, explicit)
        }
        Command::Dev {
            app,
            port,
            host,
            vite_port,
            client_entry,
            server_entry,
            allow_net,
            secret,
            database_url,
        } => tokio::runtime::Runtime::new()?.block_on(oxact_server::dev(DevConfig {
            app_dir: app,
            addr: SocketAddr::new(host, port),
            vite_port: match vite_port {
                Some(port) => port,
                None => free_port()?,
            },
            client_entry,
            server_entry,
            allow_net,
            // Em dev o servidor é HTTP local.
            security: SecurityConfig {
                secret,
                secure_cookies: false,
                ..SecurityConfig::default()
            },
            database_url,
            http: HttpOptions::default(),
            http_explicit: ExplicitHttp::default(),
        })),
        Command::Build {
            app,
            binary,
            skip_vite,
            native,
            analyze,
            strict_budgets,
            static_dir,
            warm,
        } => {
            if native {
                native_build(&app)?;
            }
            let assets = build::Assets {
                analyze,
                strict_budgets,
                static_dir,
                warm,
            };
            build::run(&app, binary.as_deref(), skip_vite || native, &assets)
        }
        Command::ImageMeta { file } => assets::image_meta(&file),
        Command::Migrate { args } => migrate::run(&args),
        Command::Snapshot { bundle, out } => {
            let code = std::fs::read_to_string(&bundle)?;
            let snapshot = oxact_runtime::create_snapshot(code).map_err(anyhow::Error::msg)?;
            std::fs::write(&out, snapshot)?;
            Ok(())
        }
    }
}

/// Opções HTTP passadas por flag ou variável de ambiente (não pelo valor
/// padrão do clap): essas vencem a seção `server` do `oxact.config.ts`.
fn explicit_http(matches: &ArgMatches) -> ExplicitHttp {
    let set = |id: &str| {
        matches
            .value_source(id)
            .is_some_and(|source| source != ValueSource::DefaultValue)
    };
    ExplicitHttp {
        compression: set("compression"),
        compression_min_bytes: set("compression_min_bytes"),
        csp: set("csp"),
        csp_policy: set("csp_policy"),
        frame_options: set("frame_options"),
        hsts: set("hsts"),
        rate_limit: set("rate_limit"),
    }
}

fn serve(source: AppSource, args: ServeArgs, http_explicit: ExplicitHttp) -> anyhow::Result<()> {
    let cpus = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    let workers = args.workers.unwrap_or(cpus);
    tokio_runtime(http_threads(workers, cpus))?.block_on(oxact_server::serve(ServerConfig {
        source,
        addr: SocketAddr::new(args.host, args.port),
        workers,
        allow_net: args.allow_net,
        security: SecurityConfig {
            secret: args.secret,
            secure_cookies: !args.insecure_cookies,
            previous_secrets: args.previous_secrets,
            session_max_age_secs: args.session_max_age,
            sliding_sessions: args.session_sliding,
        },
        database_url: args.database_url,
        http_on_isolates: match args.http {
            HttpMode::Shared => false,
            // `serve` volta ao servidor separado onde o modo não é suportado.
            HttpMode::Isolates => true,
            // No Windows o modo inline não respondeu com um único isolate.
            HttpMode::Auto => !cfg!(windows),
        },
        http: HttpOptions {
            trusted_proxies: args.trusted_proxies,
            compression: Compression {
                enabled: args.compression == Switch::On,
                min_bytes: args.compression_min_bytes,
                ..Compression::default()
            },
            headers: SecurityHeaders {
                csp: args.csp,
                csp_policy: args.csp_policy,
                frame: args.frame_options,
                hsts_max_age: args.hsts,
                ..SecurityHeaders::default()
            },
            rate_limit: args.rate_limit,
            access_log: args.access_log == AccessLog::Json,
        },
        http_explicit,
        cron: oxact_server::CronOptions {
            enabled: args.cron == Switch::On,
            lock_dir: args.cron_lock,
        },
        handoff: handoff_options(args.handoff, args.handoff_socket, args.port),
        cache: CacheOptions {
            store: args.cache_store,
            redis_url: args.redis_url,
            dir: args.cache_dir,
            max_memory: args.cache_max_memory,
        },
    }))
}

fn handoff_options(
    take_over: bool,
    socket: Option<PathBuf>,
    port: u16,
) -> Option<oxact_server::HandoffOptions> {
    let socket = match socket {
        Some(socket) => socket,
        None if take_over => oxact_server::HandoffOptions::default_socket(port),
        None => return None,
    };
    Some(oxact_server::HandoffOptions { socket, take_over })
}

#[cfg(feature = "native")]
fn native_build(app: &std::path::Path) -> anyhow::Result<()> {
    let report = tokio::runtime::Runtime::new()?.block_on(oxact_native_build::build(app))?;
    println!(
        "rolldown (sem Node): cliente {} ms ({} arquivos), servidor {} ms",
        report.client_ms, report.client_files, report.server_ms
    );
    Ok(())
}

#[cfg(not(feature = "native"))]
fn native_build(_app: &std::path::Path) -> anyhow::Result<()> {
    anyhow::bail!(
        "este binário foi compilado sem o build nativo: use `cargo build --features native`"
    )
}

/// Uma porta livre em 127.0.0.1 (o sistema escolhe).
fn free_port() -> std::io::Result<u16> {
    Ok(std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?
        .local_addr()?
        .port())
}

/// Threads do servidor HTTP: metade dos isolates, no mínimo 2 (se houver CPU).
/// No SSR o HTTP só repassa bytes, e threads demais acordam threads ociosas à
/// toa: com 1 isolate, 2 threads fazem ~15% mais req/s que 8 na página leve.
/// Mas páginas em cache (ISR) e arquivos estáticos rodam só no HTTP, então
/// abaixo de 2 o cache vira o gargalo (BENCHMARKS.md).
fn http_threads(isolates: usize, cpus: usize) -> usize {
    let cpus = cpus.max(1);
    isolates.div_ceil(2).max(2).min(cpus)
}

/// Runtime do HTTP e do banco. `TOKIO_WORKER_THREADS`, se definido, vence.
fn tokio_runtime(threads: usize) -> std::io::Result<tokio::runtime::Runtime> {
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    if std::env::var_os("TOKIO_WORKER_THREADS").is_none() {
        builder.worker_threads(threads);
    }
    builder.enable_all().build()
}

#[cfg(test)]
mod explicit_tests {
    use super::*;

    /// Só o que o usuário passou conta como flag: o valor padrão do clap não
    /// pode apagar a seção `server` do `oxact.config.ts`.
    #[test]
    fn only_passed_flags_are_explicit() {
        let matches = Cli::command()
            .try_get_matches_from(["oxact", "start", "--csp", "off", "--hsts", "60"])
            .unwrap();
        let explicit = explicit_http(matches.subcommand_matches("start").unwrap());
        assert!(explicit.csp && explicit.hsts);
        assert!(!explicit.compression && !explicit.frame_options && !explicit.rate_limit);
    }
}
