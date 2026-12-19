//! Testes da Fase 14B: upload em actions e formulário sem JS, pela borda HTTP
//! inteira (a mesma função que cada conexão chama), com um bundle JS mínimo.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use oxact_runtime::{Limits, PoolOptions, RenderPool, ServerSource};
use serde_json::{Value, json};

use crate::options::HttpOptions;
use crate::{SecurityConfig, actions, security};

const BUNDLE: &str = r#"
    const host = globalThis.__oxact_host;
    globalThis.__oxact_handler = async (id, input) => {
      host.begin(id);
      const state = input.formState ? JSON.stringify(input.formState) : "sem-estado";
      host.head(id, 200, [["x-oxact-cache", "60;t;"]]);
      await host.chunk(id, "<html>" + input.url + " " + state + "</html>");
      host.end(id);
    };
    const texto = { type: "object", properties: { titulo: { type: "string", minLength: 3 } },
                    required: ["titulo"], additionalProperties: false };
    const foto = { type: "object", properties: {
        titulo: { type: "string", minLength: 3 },
        foto: { type: "string", format: "binary", contentEncoding: "binary" } },
      required: ["titulo", "foto"], additionalProperties: false };
    globalThis.__oxact_invoke_handler = async (id, name, payload) => {
      let result;
      if (name === "oxact:actions") {
        result = [
          { id: "foto", policy: { type: "public" }, rateLimit: null, schema: foto,
            upload: { maxBytes: 1024, maxFiles: 1, types: ["image/png"] } },
          { id: "texto", policy: { type: "public" }, rateLimit: null, schema: texto, upload: null },
          { id: "privada", policy: { type: "authenticated" }, rateLimit: null, schema: foto,
            upload: { maxBytes: 1024 } },
          { id: "vai", policy: { type: "public" }, rateLimit: null, schema: texto, upload: null },
        ];
      } else if (payload.id === "foto") {
        const file = payload.files[0];
        const bytes = await host.uploads.read(file.token, 0, file.size);
        result = { ok: true, data: { titulo: payload.input.titulo, name: file.name, type: file.type,
                                      size: file.size, first: bytes[1] } };
      } else if (payload.id === "vai") {
        result = { ok: true, data: null, redirect: "/destino" };
      } else {
        result = { ok: true, data: payload.input.titulo.toUpperCase() };
      }
      host.reply(id, result);
      host.end(id);
    };
"#;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR resto";

async fn server() -> crate::http::Http {
    let pool = RenderPool::start(
        ServerSource::Bundle(BUNDLE.to_owned()),
        PoolOptions {
            workers: 1,
            limits: Limits::default(),
            allow_net: vec![],
            database: None,
            cache: None,
        },
    )
    .unwrap();
    let manifest = actions::load_manifest(&pool).await.unwrap();
    let security = security(SecurityConfig {
        secret: None,
        secure_cookies: true,
        ..SecurityConfig::default()
    })
    .unwrap();
    let (assets, images) = crate::images::production(Vec::new(), &[]);
    let app = crate::prod::app(
        pool,
        vec!["/assets/app.js".into()],
        oxact_bundle::StaticFiles::new(assets),
        manifest,
        security,
        HttpOptions::default(),
        crate::edge::Edge::default(),
        images,
    )
    .unwrap();
    crate::http::Http::new(app)
}

async fn send(http: &crate::http::Http, request: Request<Body>) -> Response {
    let peer: SocketAddr = ([127, 0, 0, 1], 9).into();
    http.respond(request, peer).await.unwrap()
}

async fn json_of(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

fn multipart(parts: &[(&str, Option<&str>, &[u8])]) -> (String, Vec<u8>) {
    let boundary = "rrBoundary";
    let mut body = Vec::new();
    for (name, file, data) in parts {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        let disposition = match file {
            Some(file) => format!(
                "Content-Disposition: form-data; name=\"{name}\"; filename=\"{file}\"\r\nContent-Type: image/png\r\n\r\n"
            ),
            None => format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n"),
        };
        body.extend_from_slice(disposition.as_bytes());
        body.extend_from_slice(data);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

fn upload(id: &str, parts: &[(&str, Option<&str>, &[u8])]) -> Request<Body> {
    let (content_type, body) = multipart(parts);
    Request::post(format!("/_oxact/action/{id}"))
        .header("content-type", content_type)
        .header("x-oxact-action", "1")
        .header("sec-fetch-site", "same-origin")
        .body(Body::from(body))
        .unwrap()
}

/// Corpo que registra se alguém começou a lê-lo.
fn watched_body(read: Arc<AtomicBool>) -> Body {
    let stream = futures::stream::once(async move {
        read.store(true, Ordering::SeqCst);
        Ok::<_, std::io::Error>(bytes::Bytes::from_static(b"--rrBoundary--\r\n"))
    });
    Body::from_stream(stream)
}

#[tokio::test(flavor = "multi_thread")]
async fn upload_reaches_js_as_file_read_on_demand() {
    let http = server().await;
    let (status, body) = json_of(
        send(
            &http,
            upload(
                "foto",
                &[
                    ("titulo", None, b"praia"),
                    ("foto", Some("c:\\fotos\\x.png"), PNG),
                ],
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["data"],
        json!({ "titulo": "praia", "name": "x.png", "type": "image/png", "size": PNG.len(), "first": b'P' })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn upload_limits_and_magic_bytes() {
    let http = server().await;
    // Header diz PNG, conteúdo é PDF.
    let (status, body) = json_of(
        send(
            &http,
            upload(
                "foto",
                &[
                    ("titulo", None, b"praia"),
                    ("foto", Some("x.png"), b"%PDF-1.4 ..."),
                ],
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"]["issues"][0]["path"], "/foto");

    let big = [b'x'; 2048];
    let (status, body) = json_of(
        send(
            &http,
            upload(
                "foto",
                &[("titulo", None, b"praia"), ("foto", Some("x.png"), &big)],
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body["error"]["code"], "payload_too_large");

    let (status, _) = json_of(
        send(
            &http,
            upload(
                "foto",
                &[
                    ("titulo", None, b"praia"),
                    ("foto", Some("a.png"), PNG),
                    ("foto", Some("b.png"), PNG),
                ],
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "maxFiles: 1");

    // O schema valida os campos de texto (sem os arquivos).
    let (status, body) = json_of(
        send(
            &http,
            upload(
                "foto",
                &[("titulo", None, b"x"), ("foto", Some("a.png"), PNG)],
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"]["issues"][0]["path"], "/titulo");

    // Action sem `upload` não aceita multipart.
    let (status, _) =
        json_of(send(&http, upload("texto", &[("titulo", None, b"abc")])).await).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // `Content-Length` acima do limite: 413 sem ler o corpo.
    let read = Arc::new(AtomicBool::new(false));
    let request = Request::post("/_oxact/action/foto")
        .header("content-type", "multipart/form-data; boundary=rrBoundary")
        .header("content-length", (10 * 1024 * 1024).to_string())
        .header("x-oxact-action", "1")
        .header("sec-fetch-site", "same-origin")
        .body(watched_body(Arc::clone(&read)))
        .unwrap();
    assert_eq!(
        send(&http, request).await.status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert!(!read.load(Ordering::SeqCst));
}

#[tokio::test(flavor = "multi_thread")]
async fn security_gate_runs_before_the_body_is_read() {
    let http = server().await;
    // Sem o header das actions / de outra origem: 403, corpo intocado.
    for (name, value) in [
        ("sec-fetch-site", "same-origin"),
        ("sec-fetch-site", "cross-site"),
    ] {
        let read = Arc::new(AtomicBool::new(false));
        let mut builder = Request::post("/_oxact/action/foto")
            .header("content-type", "multipart/form-data; boundary=rrBoundary")
            .header(name, value);
        if value == "cross-site" {
            builder = builder.header("x-oxact-action", "1");
        }
        let response = send(
            &http,
            builder.body(watched_body(Arc::clone(&read))).unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(
            !read.load(Ordering::SeqCst),
            "CSRF antes do corpo ({value})"
        );
    }
    // Policy: sem sessão, 401 sem ler o corpo.
    let read = Arc::new(AtomicBool::new(false));
    let request = Request::post("/_oxact/action/privada")
        .header("content-type", "multipart/form-data; boundary=rrBoundary")
        .header("x-oxact-action", "1")
        .header("sec-fetch-site", "same-origin")
        .body(watched_body(Arc::clone(&read)))
        .unwrap();
    assert_eq!(
        send(&http, request).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(!read.load(Ordering::SeqCst), "policy antes do corpo");
    // JSON também: o corpo só é lido depois do portão.
    let read = Arc::new(AtomicBool::new(false));
    let request = Request::post("/_oxact/action/texto")
        .header("content-type", "application/json")
        .header("sec-fetch-site", "same-origin")
        .body(watched_body(Arc::clone(&read)))
        .unwrap();
    assert_eq!(send(&http, request).await.status(), StatusCode::FORBIDDEN);
    assert!(!read.load(Ordering::SeqCst));
    let _ = header::CONTENT_TYPE;
}

fn form_post(path: &str, body: &str, site: &str) -> Request<Body> {
    Request::post(path)
        .header("content-type", "application/x-www-form-urlencoded")
        .header("sec-fetch-site", site)
        .body(Body::from(body.to_owned()))
        .unwrap()
}

async fn text_of(response: Response) -> (StatusCode, axum::http::HeaderMap, String) {
    let status = response.status();
    let headers = response.headers().clone();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, headers, String::from_utf8_lossy(&body).into_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn form_without_js_redirects_with_303() {
    let http = server().await;
    let (status, headers, _) = text_of(
        send(
            &http,
            form_post(
                "/pagina?x=1",
                "%24ACTION_ID_texto=&titulo=abcd",
                "same-origin",
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(
        headers[header::LOCATION],
        "/pagina?x=1",
        "volta para a mesma URL"
    );

    // `redirect()` da action vira o destino do 303.
    let (status, headers, _) = text_of(
        send(
            &http,
            form_post("/pagina", "%24ACTION_ID_vai=&titulo=abcd", "same-origin"),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/destino");
}

#[tokio::test(flavor = "multi_thread")]
async fn form_validation_rerenders_with_the_action_state() {
    let http = server().await;
    let (status, headers, html) = text_of(
        send(
            &http,
            form_post(
                "/pagina",
                "%24ACTION_ID_texto=&%24ACTION_KEY=k123&titulo=a",
                "same-origin",
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
    assert!(headers.get("x-oxact-cache").is_none(), "nunca do cache");
    let state: Value = serde_json::from_str(
        html.trim_start_matches("<html>/pagina ")
            .trim_end_matches("</html>"),
    )
    .unwrap();
    assert_eq!(state[0]["ok"], false);
    assert_eq!(state[0]["error"]["code"], "validation");
    assert_eq!(state[0]["error"]["issues"][0]["path"], "/titulo");
    assert_eq!(state[1], "k123");
    assert_eq!(state[2], "texto");
    assert_eq!(state[3], 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn form_csrf_and_policy_before_the_body() {
    let http = server().await;
    // Outra origem: 403 sem ler nada do corpo.
    let read = Arc::new(AtomicBool::new(false));
    let request = Request::post("/pagina")
        .header("content-type", "application/x-www-form-urlencoded")
        .header("sec-fetch-site", "cross-site")
        .header("content-length", (16 * 1024 * 1024).to_string())
        .body(watched_body(Arc::clone(&read)))
        .unwrap();
    assert_eq!(send(&http, request).await.status(), StatusCode::FORBIDDEN);
    assert!(!read.load(Ordering::SeqCst), "CSRF antes do corpo");

    // Policy: só o id foi lido; o resto (o arquivo) não.
    let (status, _, html) = text_of(
        send(
            &http,
            form_post(
                "/pagina",
                "%24ACTION_ID_privada=&titulo=abcd",
                "same-origin",
            ),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(html.contains("Entre na sua conta"));

    // POST sem id de action (formulário escrito à mão, ou o `$ACTION_REF_`
    // do Flight): 405, sem JS (ADR-0014). Página só recebe POST de action.
    for body in ["busca=x", "%24ACTION_REF_1=&busca=x"] {
        let (status, _, _) =
            text_of(send(&http, form_post("/pagina", body, "same-origin")).await).await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{body}");
    }
}
