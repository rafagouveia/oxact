//! Testes do PPR (ADR-0017) e do aquecimento pelo tráfego, pela borda HTTP
//! inteira, com um bundle JS mínimo que faz o papel do React: o SSR inteiro,
//! o prerender do shell (invoke) e o resume dos buracos.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::http::{Request, header};
use axum::response::Response;
use oxact_runtime::{Limits, PoolOptions, RenderPool, ServerSource};
use serde_json::json;

use crate::options::HttpOptions;
use crate::{App, SecurityConfig, actions, security};

const BUNDLE: &str = r#"
    const host = globalThis.__oxact_host;
    let prerenders = 0;
    // Identifica a instância que fez o shell (réplicas no mesmo Redis).
    const instance = Math.random().toString(36).slice(2);
    let isr = 0;
    globalThis.__oxact_handler = async (id, input) => {
      host.begin(id);
      const user = input.session ? input.session.user : "anonimo";
      if (input.kind === "resume") {
        if (input.url.startsWith("/falha")) throw new Error("resume quebrou");
        // O estado guardado pelo Rust volta como veio.
        await host.chunk(id, '<div hidden id="S:0">' + user + " " + input.ppr + "</div>");
        await new Promise((resolve) => setTimeout(resolve, 20));
        await host.chunk(id, '<script nonce="' + input.nonce + '">$RC()</script></body></html>');
        host.end(id);
        return;
      }
      if (input.url.startsWith("/isr")) {
        isr++;
        host.head(id, 200, [["x-oxact-cache", "60;;"]]);
        await host.chunk(id, "<html>isr " + input.url + " #" + isr + "</html>");
        host.end(id);
        return;
      }
      // SSR inteiro (a primeira visita): a diretiva ensina que a rota tem PPR.
      host.head(id, 200, [["x-oxact-cache", "ppr;60;vitrine;page"], ["cache-control", "private, no-store"]]);
      await host.chunk(id, "<html>ssr " + user + "</html>");
      host.end(id);
    };
    globalThis.__oxact_invoke_handler = async (id, name, payload) => {
      let result;
      if (name === "oxact:actions") {
        result = [{ id: "entrar", policy: { type: "public" }, rateLimit: null,
                    schema: { type: "object", additionalProperties: false } }];
      } else if (name === "oxact:action") {
        result = { ok: true, data: null, session: { type: "signIn", user: "ana", data: {} } };
      } else if (name === "oxact:prerender") {
        prerenders++;
        // O prerender só recebe a URL, o marcador do nonce e os módulos.
        const keys = Object.keys(payload).sort().join(",");
        result = {
          status: 200,
          headers: [["link", "</a.css>; rel=preload; as=style"], ["set-cookie", "x=1"], ["vary", "cookie"]],
          html: '<html><body><script nonce="' + payload.nonce + '">shell</script><p>' + keys + " " + payload.url +
                " #" + prerenders + " @" + instance + '</p><style nonce="' + payload.nonce + '"></style>',
          state: "ESTADO",
          directive: "ppr;60;vitrine;page",
          reasons: ["useSession()"],
        };
      }
      host.reply(id, result);
      host.end(id);
    };
"#;

async fn server(warm: Option<crate::warm::WarmOptions>) -> (crate::http::Http, Arc<App>) {
    server_with(warm, SecurityConfig::default()).await
}

async fn server_with(
    warm: Option<crate::warm::WarmOptions>,
    config: SecurityConfig,
) -> (crate::http::Http, Arc<App>) {
    server_full(warm, config, None).await
}

async fn server_full(
    warm: Option<crate::warm::WarmOptions>,
    config: SecurityConfig,
    cache: Option<Arc<oxact_runtime::cache::Cache>>,
) -> (crate::http::Http, Arc<App>) {
    let tiered = cache.is_some();
    let pool = RenderPool::start(
        ServerSource::Bundle(BUNDLE.to_owned()),
        PoolOptions {
            workers: 1,
            limits: Limits::default(),
            allow_net: vec![],
            database: None,
            cache,
        },
    )
    .unwrap();
    let manifest = actions::load_manifest(&pool).await.unwrap();
    let security = security(SecurityConfig {
        secure_cookies: false,
        ..config
    })
    .unwrap();
    let (assets, images) = crate::images::production(Vec::new(), &[]);
    let app = crate::prod::app_with_warm(
        pool,
        vec!["/assets/app.js".into()],
        oxact_bundle::StaticFiles::new(assets),
        manifest,
        security,
        HttpOptions::default(),
        crate::edge::Edge::default(),
        images,
        warm,
    )
    .unwrap();
    if tiered {
        crate::cache_store::connect_isr(&app);
    }
    (crate::http::Http::new(Arc::clone(&app)), app)
}

async fn send(http: &crate::http::Http, request: Request<Body>) -> Response {
    let peer: SocketAddr = ([127, 0, 0, 1], 9).into();
    http.respond(request, peer).await.unwrap()
}

struct Page {
    cache: String,
    ppr: String,
    csp: String,
    headers: axum::http::HeaderMap,
    body: String,
}

async fn get(http: &crate::http::Http, path: &str, cookie: Option<&str>) -> Page {
    let mut request = Request::get(path);
    if let Some(cookie) = cookie {
        request = request.header(header::COOKIE, cookie);
    }
    let response = send(http, request.body(Body::empty()).unwrap()).await;
    let text = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned()
    };
    let (cache, ppr, csp) = (
        text("x-oxact-cache"),
        text("x-oxact-ppr"),
        text("content-security-policy"),
    );
    let headers = response.headers().clone();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    Page {
        cache,
        ppr,
        csp,
        headers,
        body: String::from_utf8(body.to_vec()).unwrap(),
    }
}

/// Espera o shell (feito em segundo plano depois do primeiro SSR).
async fn until_shell(http: &crate::http::Http, path: &str, cookie: Option<&str>) -> Page {
    for _ in 0..200 {
        let page = get(http, path, cookie).await;
        if page.ppr == "resume" {
            return page;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("o shell de {path} não entrou no cache");
}

async fn sign_in(http: &crate::http::Http) -> String {
    let request = Request::post("/_oxact/action/entrar")
        .header("content-type", "application/json")
        .header("x-oxact-action", "1")
        .header("sec-fetch-site", "same-origin")
        .body(Body::from(json!({ "input": {} }).to_string()))
        .unwrap();
    let response = send(http, request).await;
    let cookie = response.headers()[header::SET_COOKIE].to_str().unwrap();
    cookie.split(';').next().unwrap().to_owned()
}

fn nonce_of(csp: &str) -> &str {
    csp.split("'nonce-")
        .nth(1)
        .and_then(|rest| rest.split('\'').next())
        .unwrap_or("")
}

/// O shell nunca vê a requisição e é o mesmo para todos; o nonce é o de cada
/// resposta; os buracos chegam no mesmo stream, com a sessão.
#[tokio::test(flavor = "multi_thread")]
async fn shell_from_cache_without_session_and_with_fresh_nonce() {
    let (http, _app) = server(None).await;
    // 1ª visita: o SSR inteiro (MISS) ensina a rota; o shell vem atrás.
    let first = get(&http, "/vitrine", None).await;
    assert_eq!(first.cache, "MISS");
    assert_eq!(first.body, "<html>ssr anonimo</html>");

    let cookie = sign_in(&http).await;
    let logged = until_shell(&http, "/vitrine?page=2&utm=x", Some(&cookie)).await;
    assert_eq!(logged.cache, "HIT");
    let (shell, holes) = logged.body.split_once("<div hidden").unwrap();
    // O prerender recebe só a URL canônica (a query fora da lista some), o
    // marcador do nonce e os módulos: nem sessão, nem headers, nem cookies.
    assert!(
        shell.contains("<p>bootstrapModules,locale,nonce,url /vitrine?page=2 #"),
        "{shell}"
    );
    assert!(!shell.contains("ana"), "a sessão vazou para o shell");
    assert!(holes.starts_with(" id=\"S:0\">ana ESTADO</div>"), "{holes}");
    assert!(logged.body.ends_with("</body></html>"));

    // Todo nonce do HTML (shell e buracos) é o do header desta resposta.
    let nonce = nonce_of(&logged.csp);
    assert_eq!(nonce.len(), 24);
    assert_eq!(
        logged.body.matches(&format!("nonce=\"{nonce}\"")).count(),
        3
    );
    assert_eq!(logged.body.matches("nonce=").count(), 3);
    let again = until_shell(&http, "/vitrine?page=2", None).await;
    assert_ne!(
        nonce_of(&again.csp),
        nonce,
        "nonce repetido entre respostas"
    );
    // O mesmo shell, anônimo ou com sessão.
    let strip = |body: &str, nonce: &str| {
        body.split("<div hidden")
            .next()
            .unwrap()
            .replace(nonce, "N")
    };
    assert_eq!(
        strip(&again.body, nonce_of(&again.csp)),
        strip(&logged.body, nonce)
    );
    assert!(again.body.contains("anonimo ESTADO"));

    // Headers: o `Link` do prerender passa; o que não é de página, não.
    assert_eq!(
        logged.headers[header::LINK],
        "</a.css>; rel=preload; as=style"
    );
    assert!(logged.headers.get(header::SET_COOKIE).is_none());
    assert!(
        logged
            .headers
            .keys()
            .all(|name| !name.as_str().starts_with("x-oxact-ppr-"))
    );
    assert_eq!(logged.headers[header::CACHE_CONTROL], "private, no-store");
}

/// `revalidateTag` e `revalidatePath` derrubam o shell como no ISR: a
/// próxima requisição segue o SSR e o shell é refeito.
#[tokio::test(flavor = "multi_thread")]
async fn tags_and_paths_invalidate_the_shell() {
    let (http, app) = server(None).await;
    get(&http, "/vitrine", None).await;
    let before = until_shell(&http, "/vitrine", None).await;
    app.pool.cache().revalidate(&["vitrine".into()], &[]);
    assert_eq!(get(&http, "/vitrine", None).await.cache, "MISS");
    let after = until_shell(&http, "/vitrine", None).await;
    assert_ne!(before.body, after.body, "o shell não foi refeito");

    app.pool.cache().revalidate(&[], &["/vitrine".into()]);
    assert_eq!(get(&http, "/vitrine", None).await.cache, "MISS");
    until_shell(&http, "/vitrine", None).await;
}

/// O resume que falha não corta a conexão: o documento fecha e os buracos
/// ficam com o fallback do shell.
#[tokio::test(flavor = "multi_thread")]
async fn failed_resume_closes_the_document() {
    let (http, _app) = server(None).await;
    get(&http, "/falha", None).await;
    let page = until_shell(&http, "/falha", None).await;
    assert!(page.body.starts_with("<html><body><script"));
    assert!(page.body.ends_with("</body></html>"), "{}", page.body);
    assert!(!page.body.contains("<div hidden"));
}

/// O binário conta as URLs cacheáveis sem sessão, grava as mais acessadas e,
/// no boot seguinte, as renderiza antes do tráfego: o primeiro acesso é HIT.
#[tokio::test(flavor = "multi_thread")]
async fn warm_records_top_urls_and_warms_on_boot() {
    let dir = std::env::temp_dir().join(format!("rr-warm-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let options = crate::warm::WarmOptions {
        dir: dir.clone(),
        top: 2,
        ..crate::warm::WarmOptions::default()
    };
    let (http, app) = server(Some(options.clone())).await;
    let cookie = sign_in(&http).await;
    for _ in 0..5 {
        get(&http, "/isr/quente", None).await;
    }
    for _ in 0..3 {
        get(&http, "/vitrine?utm=campanha", None).await;
    }
    get(&http, "/isr/fria", None).await;
    // Com sessão não conta.
    for _ in 0..10 {
        get(&http, "/isr/da-ana", Some(&cookie)).await;
    }
    app.warm.as_ref().unwrap().save().unwrap();
    let saved = crate::warm::read_file(&dir.join("warm.json")).unwrap();
    let urls: Vec<&str> = saved.iter().map(|u| u.url.as_str()).collect();
    assert_eq!(urls, ["/isr/quente", "/vitrine"], "top 2, URL canônica");
    drop(http);

    // Restart: o aquecimento roda antes de ouvir a porta.
    let (http, app) = server(Some(options)).await;
    let report = crate::warm::start(&app, None).await.unwrap();
    assert_eq!(report.warmed, 2, "{report:?}");
    assert_eq!(get(&http, "/isr/quente", None).await.cache, "HIT");
    let vitrine = get(&http, "/vitrine", None).await;
    assert_eq!(
        (vitrine.cache.as_str(), vitrine.ppr.as_str()),
        ("HIT", "resume")
    );
    // Uma URL que não estava no arquivo segue fria.
    assert_eq!(get(&http, "/isr/fria", None).await.cache, "MISS");
    let _ = std::fs::remove_dir_all(&dir);
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// Draft mode (Fase 15D): em preview, nada de PPR nem warm. O shell não é
/// lido (a resposta é o SSR inteiro, privado), uma rota nova não é aprendida
/// (nenhum shell é feito a partir de um preview) e nada entra no warm.json.
#[tokio::test(flavor = "multi_thread")]
async fn draft_mode_skips_ppr_and_warm() {
    let dir = std::env::temp_dir().join(format!("rr-warm-draft-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let options = crate::warm::WarmOptions {
        dir: dir.clone(),
        ..crate::warm::WarmOptions::default()
    };
    let (http, app) = server(Some(options)).await;
    let token = app.security.draft.issue(now_unix());
    let draft = oxact_security::draft::set_cookie(Some(&token), false);
    let draft = draft.split(';').next().unwrap();

    get(&http, "/vitrine", None).await;
    until_shell(&http, "/vitrine", None).await;
    let preview = get(&http, "/vitrine", Some(draft)).await;
    assert_eq!(preview.ppr, "", "preview leu o shell");
    assert_eq!(preview.body, "<html>ssr anonimo</html>");
    assert_eq!(preview.headers[header::CACHE_CONTROL], "private, no-store");
    assert_eq!(preview.headers["x-oxact-draft"], "1");

    // Rota nova vista só em preview: nem shell, nem rota aprendida.
    for _ in 0..3 {
        get(&http, "/so-preview", Some(draft)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(app.ppr.as_ref().unwrap().canonical("/so-preview").is_none());
    assert_eq!(get(&http, "/so-preview", None).await.cache, "MISS");

    app.warm.as_ref().unwrap().save().unwrap();
    let saved = crate::warm::read_file(&dir.join("warm.json")).unwrap();
    let urls: Vec<&str> = saved.iter().map(|u| u.url.as_str()).collect();
    assert!(urls.contains(&"/vitrine"), "{urls:?}");
    // Só a requisição anônima de /so-preview contou (a do preview, não).
    assert_eq!(
        saved
            .iter()
            .find(|u| u.url == "/so-preview")
            .map(|u| u.hits),
        Some(1)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Sessão da Fase 15A com renovação deslizante: o `Set-Cookie` da renovação
/// sai nos headers, antes do shell, e o buraco vê a mesma sessão.
#[tokio::test(flavor = "multi_thread")]
async fn sliding_session_renewal_goes_out_before_the_shell() {
    let (http, app) = server_with(
        None,
        SecurityConfig {
            secret: Some("um-segredo-de-teste-com-mais-de-32-caracteres".into()),
            sliding_sessions: true,
            session_max_age_secs: Some(120),
            ..SecurityConfig::default()
        },
    )
    .await;
    let cookie = sign_in(&http).await;
    get(&http, "/vitrine", None).await;
    until_shell(&http, "/vitrine", None).await;
    // Cookie autêntico na segunda metade da vida. Evita depender do segundo
    // inteiro em que o teste inicia ou da velocidade da máquina.
    let keys = &app.security.keys;
    let value = oxact_security::session::cookie_value(&cookie).unwrap();
    let mut signed_in = keys.decode(value, actions::now()).unwrap().session;
    signed_in.expires_at = actions::now() + 45;
    let cookie = format!("rr_session={}", keys.encode(&signed_in));
    let page = until_shell(&http, "/vitrine", Some(&cookie)).await;
    let renewed = page
        .headers
        .get(header::SET_COOKIE)
        .expect("a renovação não saiu nos headers")
        .to_str()
        .unwrap();
    assert!(renewed.starts_with("rr_session="), "{renewed}");
    let value = oxact_security::session::cookie_value(renewed).unwrap();
    let after = keys.decode(value, actions::now()).unwrap().session;
    assert_eq!(after.sid, signed_in.sid);
    assert_eq!(after.user, signed_in.user);
    assert!(after.expires_at > signed_in.expires_at);
    assert!(page.body.contains("ana ESTADO"), "o buraco perdeu a sessão");
    assert!(
        !page
            .body
            .split("<div hidden")
            .next()
            .unwrap()
            .contains("ana")
    );
}

/// Uma instância com o cache em L1 + L2 (`CacheStore` da Fase 14A).
async fn tiered(
    options: &crate::CacheOptions,
    section: &crate::CacheSection,
) -> (crate::http::Http, Arc<App>) {
    let cache = crate::cache_store::build(options, section, "b1")
        .await
        .unwrap();
    server_full(None, SecurityConfig::default(), Some(cache)).await
}

/// O shell vai para o L2 como as páginas ISR: depois de um restart (disco),
/// a rota é conhecida no boot e o primeiro acesso já sai do shell guardado.
#[tokio::test(flavor = "multi_thread")]
async fn shell_survives_a_restart_with_the_disk_store() {
    let dir = std::env::temp_dir().join(format!("rr-ppr-disk-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let options = crate::CacheOptions {
        store: Some(crate::StoreKind::Disk),
        dir: Some(dir.clone()),
        ..crate::CacheOptions::default()
    };
    let section = crate::CacheSection::default();
    let (http, app) = tiered(&options, &section).await;
    get(&http, "/vitrine", None).await;
    let before = until_shell(&http, "/vitrine", None).await;
    app.pool.cache().flush().await;
    drop(http);
    drop(app);

    let (http, _app) = tiered(&options, &section).await;
    let first = get(&http, "/vitrine", None).await;
    assert_eq!(
        (first.cache.as_str(), first.ppr.as_str()),
        ("HIT", "resume")
    );
    let strip = |page: &Page| {
        let nonce = nonce_of(&page.csp).to_owned();
        page.body
            .split("<div hidden")
            .next()
            .unwrap()
            .replace(&nonce, "N")
    };
    assert_eq!(strip(&first), strip(&before), "o mesmo shell de antes");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Duas réplicas com o mesmo Redis: o shell que A fez sai do cache em B (a
/// rota chega por pub/sub). Precisa de `OXACT_TEST_REDIS_URL`.
#[cfg(feature = "redis")]
#[tokio::test(flavor = "multi_thread")]
async fn replicas_share_the_shell_through_redis() {
    let Ok(url) = std::env::var("OXACT_TEST_REDIS_URL") else {
        eprintln!("OXACT_TEST_REDIS_URL ausente: teste do Redis pulado");
        return;
    };
    let options = crate::CacheOptions {
        redis_url: Some(url),
        ..crate::CacheOptions::default()
    };
    let section = crate::CacheSection {
        redis: Some(crate::config::RedisSection {
            url: None,
            prefix: Some(format!("rr-ppr-{}", std::process::id())),
        }),
        ..crate::CacheSection::default()
    };
    let (a, app_a) = tiered(&options, &section).await;
    let (b, _app_b) = tiered(&options, &section).await;
    get(&a, "/vitrine", None).await;
    let shell = until_shell(&a, "/vitrine", None).await;
    let made_by = shell
        .body
        .split(" @")
        .nth(1)
        .unwrap()
        .split('<')
        .next()
        .unwrap();
    app_a.pool.cache().flush().await;
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    let page = loop {
        let page = get(&b, "/vitrine", None).await;
        if page.ppr == "resume" || std::time::Instant::now() > deadline {
            break page;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!((page.cache.as_str(), page.ppr.as_str()), ("HIT", "resume"));
    assert!(
        page.body.contains(&format!(" @{made_by}<")),
        "B renderizou o próprio shell em vez de ler o de A: {}",
        page.body
    );
}
