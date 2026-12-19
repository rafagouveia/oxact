//! APIs Web de rede e criptografia (ADR-0007): `fetch` com allowlist e Web
//! Crypto, implementados pelas extensões `deno_fetch` e `deno_crypto`.

use std::sync::{Arc, OnceLock};

use deno_core::{Extension, OpState};
use deno_permissions::{
    Permissions, PermissionsContainer, PermissionsOptions, RuntimePermissionDescriptorParser,
};
use deno_tls::RootCertStoreProvider;
use deno_tls::rustls::RootCertStore;

/// Raízes de certificado embutidas (webpki-roots), carregadas uma vez.
struct WebpkiRoots(OnceLock<RootCertStore>);

impl RootCertStoreProvider for WebpkiRoots {
    fn get_or_try_init(&self) -> Result<&RootCertStore, deno_error::JsErrorBox> {
        Ok(self.0.get_or_init(deno_tls::create_default_root_cert_store))
    }
}

// O `fetch` do Deno carrega `ext:deno_net/02_tls.js` só para clientes HTTP
// customizados com certificado; um stub evita trazer o `deno_net` inteiro.
deno_core::extension!(deno_net, lazy_loaded_js = [dir "js/stubs", "02_tls.js"]);

pub(crate) fn extensions() -> Vec<Extension> {
    static ROOTS: OnceLock<Arc<WebpkiRoots>> = OnceLock::new();
    let roots = ROOTS.get_or_init(|| Arc::new(WebpkiRoots(OnceLock::new())));
    vec![
        deno_net::init(),
        deno_fetch::deno_fetch::init(deno_fetch::Options {
            user_agent: format!("oxact/{}", env!("CARGO_PKG_VERSION")),
            root_cert_store_provider: Some(Arc::clone(roots) as Arc<dyn RootCertStoreProvider>),
            ..Default::default()
        }),
        deno_crypto::deno_crypto::init(None),
    ]
}

/// Instala as permissões do isolate: só rede, só para os hosts liberados.
/// Lista vazia nega tudo; `*` libera qualquer host.
pub(crate) fn install_permissions(state: &mut OpState, allow_net: &[String]) -> Result<(), String> {
    let parser = Arc::new(RuntimePermissionDescriptorParser::new(
        sys_traits::impls::RealSys,
    ));
    let allow_net = match allow_net {
        [] => None,
        hosts if hosts.iter().any(|h| h == "*") => Some(vec![]),
        hosts => Some(hosts.to_vec()),
    };
    let permissions = Permissions::from_options(
        parser.as_ref(),
        &PermissionsOptions {
            allow_net,
            prompt: false,
            ..Default::default()
        },
    )
    .map_err(|e| format!("allowlist de rede inválida: {e}"))?;
    state.put(PermissionsContainer::new(parser, permissions));
    Ok(())
}
