//! Plugin do Rolldown com o que o plugin do Vite (`@oxact/vite`) faz no
//! build de produção: módulos virtuais, rotas, `"use server"`, CSS e os shims
//! do Node para o renderizador do React (ADR-0011).

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use arcstr::ArcStr;
use rolldown_common::ModuleType;
use rolldown_common::side_effects::HookSideEffects;
use rolldown_plugin::{
    HookLoadArgs, HookLoadOutput, HookLoadReturn, HookResolveIdArgs, HookResolveIdOutput,
    HookResolveIdReturn, HookTransformArgs, HookTransformOutput, HookTransformReturn, HookUsage,
    Plugin, PluginContext, SharedLoadPluginContext, SharedTransformPluginContext,
};

use crate::{routes, use_server};

const ROUTES_ID: &str = "virtual:oxact/routes";
const SERVER_ENTRY_ID: &str = "virtual:oxact/entry-server";
pub const CLIENT_ENTRY_ID: &str = "virtual:oxact/entry-client";
const MANIFEST_ID: &str = "virtual:oxact/client-manifest";
const SHIM_PREFIX: &str = "\0oxact:node-shim:";

// As mesmas fontes que o plugin do Vite usa (packages/vite/shims).
const SHIMS: [(&str, &str); 3] = [
    ("util", include_str!("../../../packages/vite/shims/util.js")),
    (
        "crypto",
        include_str!("../../../packages/vite/shims/crypto.js"),
    ),
    (
        "stream",
        include_str!("../../../packages/vite/shims/stream.js"),
    ),
];
const REACT_PATCH: &str = include_str!("../../../packages/vite/shims/react-server-patch.js");

/// Módulos do Node que o Node tem e o runtime não: importados pelo React, falham
/// no build (nunca em produção).
const NODE_BUILTINS: [&str; 12] = [
    "fs",
    "path",
    "os",
    "net",
    "http",
    "https",
    "events",
    "buffer",
    "child_process",
    "worker_threads",
    "zlib",
    "url",
];

#[derive(Debug)]
pub struct OxactPlugin {
    pub root: PathBuf,
    pub app_dir: PathBuf,
    pub server: bool,
    /// Manifest do build do cliente (JSON), para o build do servidor.
    pub client_manifest: Option<String>,
    /// CSS lido no build do cliente, por id de módulo.
    pub css: Arc<Mutex<HashMap<String, String>>>,
}

fn virtual_id(id: &str) -> ArcStr {
    format!("\0{id}").into()
}

fn js(code: String) -> HookLoadReturn {
    Ok(Some(HookLoadOutput {
        code: code.into(),
        module_type: Some(ModuleType::Js),
        ..Default::default()
    }))
}

impl OxactPlugin {
    fn rel(&self, file: &Path) -> String {
        file.strip_prefix(&self.root)
            .unwrap_or(file)
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/")
    }
}

/// Diretiva `"use cache"` (com aspas simples ou duplas) em algum lugar.
fn has_use_cache(code: &str) -> bool {
    code.contains("\"use cache\"") || code.contains("'use cache'")
}

/// `react-dom-server.bun.(production|development).js` (ADR-0011)
fn is_react_server(id: &str) -> bool {
    id.contains("react-dom-server.bun.")
}

/// Mesmo patch do plugin do Vite: `Buffer.byteLength(x, "utf8")` vira uma
/// função local, e `setTimeout(fn, 0)` vira o immediate da ponte do runtime.
pub fn patch_react_server(code: &str) -> anyhow::Result<String> {
    let code = &patch_prerender_nonce(code)?;
    let mut body = String::with_capacity(code.len());
    let mut rest = code.as_str();
    while let Some(start) = rest.find("Buffer.byteLength(") {
        body.push_str(&rest[..start]);
        let after = &rest[start + "Buffer.byteLength(".len()..];
        let Some(end) = after.find(", \"utf8\")") else {
            anyhow::bail!("oxact: Buffer.byteLength em formato inesperado no react-dom");
        };
        let argument = &after[..end];
        if argument.contains(['(', ')', ',']) {
            anyhow::bail!("oxact: Buffer.byteLength em formato inesperado no react-dom");
        }
        body.push_str("__oxact_byteLength(");
        body.push_str(argument);
        body.push(')');
        rest = &after[end + ", \"utf8\")".len()..];
    }
    body.push_str(rest);
    // `useActionState` sem JS: o hash do Bun vira o do patch.
    let body = body.replace("Bun.hash(", "__oxact_hash(");
    for forbidden in ["Buffer", "Bun.", "global.", "__dirname", "require.resolve"] {
        if contains_word(&body, forbidden) {
            anyhow::bail!(
                "oxact: o react-dom/server.bun usa `{forbidden}`, que o runtime não cobre (ADR-0011)"
            );
        }
    }
    Ok(format!("{body}\n{REACT_PATCH}"))
}

/// PPR (ADR-0017), como no plugin do Vite: o `prerender` passa a repassar o
/// `nonce` (um marcador que o Rust troca pelo nonce de cada resposta).
fn patch_prerender_nonce(code: &str) -> anyhow::Result<String> {
    if !code.contains("exports.prerender = function") {
        return Ok(code.to_owned());
    }
    const CALL: &str = "createRenderState(";
    let mut found = None;
    for (index, _) in code.match_indices(CALL) {
        let after = &code[index + CALL.len()..];
        let trimmed = after.trim_start();
        let Some(rest) = trimmed.strip_prefix("resources,") else {
            continue;
        };
        let value = rest.trim_start();
        if !value.starts_with("void 0,") {
            continue;
        }
        if found.is_some() {
            found = None;
            break;
        }
        let start = code.len() - value.len();
        found = Some(start);
    }
    let Some(start) = found else {
        anyhow::bail!(
            "oxact: o prerender do react-dom/server.bun mudou de forma (nonce do PPR, ADR-0017)"
        );
    };
    Ok(format!(
        "{}options ? options.nonce : void 0,{}",
        &code[..start],
        &code[start + "void 0,".len()..]
    ))
}

fn contains_word(text: &str, word: &str) -> bool {
    text.match_indices(word).any(|(index, _)| {
        index == 0
            || !text[..index]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '$')
    })
}

impl Plugin for OxactPlugin {
    fn name(&self) -> Cow<'static, str> {
        Cow::Borrowed("oxact")
    }

    fn register_hook_usage(&self) -> HookUsage {
        HookUsage::ResolveId | HookUsage::Load | HookUsage::Transform
    }

    async fn resolve_id(
        &self,
        _ctx: &PluginContext,
        args: &HookResolveIdArgs<'_>,
    ) -> HookResolveIdReturn {
        let specifier = args.specifier;
        if [ROUTES_ID, SERVER_ENTRY_ID, CLIENT_ENTRY_ID, MANIFEST_ID].contains(&specifier) {
            return Ok(Some(HookResolveIdOutput::from_id(virtual_id(specifier))));
        }
        if self.server && args.importer.is_some_and(|i| i.contains("react-dom")) {
            let name = specifier.strip_prefix("node:").unwrap_or(specifier);
            if SHIMS.iter().any(|(shim, _)| *shim == name) {
                return Ok(Some(HookResolveIdOutput::from_id(ArcStr::from(format!(
                    "{SHIM_PREFIX}{name}"
                )))));
            }
            if NODE_BUILTINS.contains(&name) {
                anyhow::bail!(
                    "oxact: o react-dom importa o módulo do Node \"{specifier}\", que o runtime não cobre (ADR-0011)"
                );
            }
        }
        // Como no Vite: "/app/page.tsx" é relativo à raiz do projeto.
        if let Some(rest) = specifier.strip_prefix('/') {
            let file = self.root.join(rest);
            if file.is_file() {
                return Ok(Some(HookResolveIdOutput::from_id(ArcStr::from(
                    file.to_string_lossy().as_ref(),
                ))));
            }
        }
        Ok(None)
    }

    async fn load(&self, _ctx: SharedLoadPluginContext, args: &HookLoadArgs<'_>) -> HookLoadReturn {
        let id = args.id;
        if let Some(name) = id.strip_prefix(SHIM_PREFIX) {
            let source = SHIMS
                .iter()
                .find(|(shim, _)| *shim == name)
                .map(|(_, s)| *s);
            return js(source.unwrap_or_default().to_owned());
        }
        if let Some(target) = id.strip_prefix('\0') {
            return match target {
                ROUTES_ID => {
                    let app = routes::scan_app(&self.app_dir)?;
                    js(routes::routes_module(&app, &self.root, self.server))
                }
                SERVER_ENTRY_ID => js([
                    r#"import { createServerApp } from "@oxact/server";"#,
                    &format!(r#"import routes from "{ROUTES_ID}";"#),
                    &format!(r#"import manifest from "{MANIFEST_ID}";"#),
                    "createServerApp({ routes, manifest });",
                ]
                .join("\n")),
                CLIENT_ENTRY_ID => js([
                    r#"import { startClient } from "@oxact/client/start";"#,
                    &format!(r#"import routes from "{ROUTES_ID}";"#),
                    "startClient({ routes });",
                ]
                .join("\n")),
                MANIFEST_ID => js(format!(
                    "export default {};",
                    self.client_manifest.as_deref().unwrap_or("null")
                )),
                _ => Ok(None),
            };
        }
        if Path::new(id).extension().is_some_and(|ext| ext == "css") {
            // CSS vira asset no cliente (ver lib.rs); no servidor some.
            if !self.server {
                let text = std::fs::read_to_string(id)?;
                self.css
                    .lock()
                    .map_err(|_| anyhow::anyhow!("lock do CSS"))?
                    .insert(id.to_owned(), text);
            }
            return Ok(Some(HookLoadOutput {
                code: ArcStr::from(""),
                module_type: Some(ModuleType::Js),
                side_effects: Some(HookSideEffects::NoTreeshake),
                ..Default::default()
            }));
        }
        Ok(None)
    }

    async fn transform(
        &self,
        _ctx: SharedTransformPluginContext,
        args: &HookTransformArgs<'_>,
    ) -> HookTransformReturn {
        let id = args.id;
        if self.server && is_react_server(id) {
            return Ok(Some(HookTransformOutput {
                code: Some(patch_react_server(args.code)?),
                ..Default::default()
            }));
        }
        if id.starts_with('\0') || id.contains("/node_modules/") {
            return Ok(None);
        }
        let file = self.rel(Path::new(id.split('?').next().unwrap_or(id)));
        if has_use_cache(args.code) {
            // O transform de `"use cache"` (chave, closures, APIs proibidas)
            // está no plugin do Vite; ignorá-lo aqui serviria sem cache.
            anyhow::bail!(
                "{file}: \"use cache\" ainda não é suportado no build nativo (--native); use o build com o Vite"
            );
        }
        Ok(
            use_server::transform(args.code, &file, self.server)?.map(|code| HookTransformOutput {
                code: Some(code),
                ..Default::default()
            }),
        )
    }
}

#[cfg(test)]
mod ppr_tests {
    use super::*;

    #[test]
    fn prerender_receives_the_nonce() {
        let code = "exports.prerender = function (children, options) {\n  createRenderState(\n    resources,\n    void 0,\n    x\n  );\n  createRenderState(resumableState, void 0, y);\n};";
        let patched = patch_prerender_nonce(code).unwrap();
        assert!(patched.contains("resources,\n    options ? options.nonce : void 0,\n    x"));
        assert!(patched.contains("createRenderState(resumableState, void 0, y)"));
        // Sem prerender no arquivo: nada muda; com outra forma: erro.
        assert_eq!(patch_prerender_nonce("var a = 1;").unwrap(), "var a = 1;");
        assert!(patch_prerender_nonce("exports.prerender = function () {};").is_err());
        assert!(has_use_cache("async function f() { \"use cache\"; }"));
        assert!(!has_use_cache("const use = 'cache';"));
    }
}
