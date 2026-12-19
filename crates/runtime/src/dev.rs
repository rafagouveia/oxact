//! Modo de desenvolvimento (ADR-0004): o isolate busca os módulos no Vite.
//!
//! Só é registrado quando o runtime sobe com [`crate::ServerSource::Dev`].

use std::cell::RefCell;
use std::rc::Rc;

use deno_core::{ModuleLoader, ModuleSpecifier, OpState, StaticModuleLoader, op2};
use deno_error::JsErrorBox;

use crate::DevSource;

const RUNNER_SPECIFIER: &str = "oxact:module-runner";
const DEV_SPECIFIER: &str = "oxact:dev";
const MAIN_SPECIFIER: &str = "oxact:dev-main";

struct DevState {
    invoke_url: String,
    client: reqwest::Client,
}

/// Encaminha uma mensagem do module runner para o plugin do Vite.
#[op2]
#[string]
async fn op_rr_dev_invoke(
    state: Rc<RefCell<OpState>>,
    #[string] body: String,
) -> Result<String, JsErrorBox> {
    let (url, client) = {
        let state = state.borrow();
        let dev = state.borrow::<DevState>();
        (dev.invoke_url.clone(), dev.client.clone())
    };
    let response = client
        .post(url)
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| JsErrorBox::generic(format!("Vite inacessível: {e}")))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| JsErrorBox::generic(e.to_string()))?;
    if !status.is_success() {
        return Err(JsErrorBox::generic(format!(
            "Vite respondeu {status}: {text}"
        )));
    }
    Ok(text)
}

/// `console.*` do V8 em dev: vai para o `tracing` (o MCP do dev guarda; o
/// terminal já mostrou a linha).
#[op2(fast)]
fn op_rr_dev_log(#[smi] level: u32, #[string] text: &str) {
    const TARGET: &str = "oxact::console";
    match level {
        3 => tracing::error!(target: TARGET, "{text}"),
        2 => tracing::warn!(target: TARGET, "{text}"),
        0 => tracing::debug!(target: TARGET, "{text}"),
        _ => tracing::info!(target: TARGET, "{text}"),
    }
}

deno_core::extension!(
    oxact_dev,
    deps = [oxact_runtime],
    ops = [op_rr_dev_invoke, op_rr_dev_log],
    esm_entry_point = "ext:oxact_dev/dev_host.js",
    esm = [dir "js", "dev_host.js"],
    options = { vite_origin: String },
    state = |state, options| {
        state.put(DevState {
            invoke_url: format!("{}/__oxact/invoke", options.vite_origin),
            client: reqwest::Client::new(),
        });
    },
);

/// Módulo principal do isolate em dev: sobe o module runner e importa o
/// entry de servidor da aplicação.
pub(crate) fn main_module(
    source: &DevSource,
) -> Result<(String, String, Rc<dyn ModuleLoader>), String> {
    let parse = |specifier: &str| ModuleSpecifier::parse(specifier).map_err(|e| e.to_string());
    let loader = StaticModuleLoader::new([
        (parse(RUNNER_SPECIFIER)?, source.module_runner.clone()),
        (
            parse(DEV_SPECIFIER)?,
            include_str!("../js/dev_runner.js").to_owned(),
        ),
        // O plugin-rsc injeta este import no Flight (modo RSC, ADR-0014).
        (
            parse("node:async_hooks")?,
            include_str!("../js/async_hooks.js").to_owned(),
        ),
    ]);
    let config = serde_json::json!({ "entry": source.entry });
    let code = format!("import {{ start }} from \"{DEV_SPECIFIER}\";\nawait start({config});\n");
    Ok((MAIN_SPECIFIER.to_owned(), code, Rc::new(loader)))
}
