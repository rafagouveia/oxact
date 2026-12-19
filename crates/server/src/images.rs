//! Ligação do otimizador de imagens (`oxact-assets`) com o servidor:
//! `GET /_oxact/image`.

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::response::Response;
use bytes::Bytes;
use oxact_assets::{
    BuildManifest, ImageService, Local, MANIFEST_PATH, ServiceOptions, VARIANT_PREFIX,
};
use oxact_bundle::Asset;

use crate::App;

pub(crate) async fn handle(
    State(app): State<Arc<App>>,
    request: axum::extract::Request,
) -> Response {
    let (parts, _) = request.into_parts();
    let response = app
        .images
        .respond(parts.uri.query().unwrap_or(""), &parts.headers)
        .await;
    let (parts, body) = response.into_parts();
    Response::from_parts(parts, Body::from(body))
}

fn disk_cache() -> Option<std::path::PathBuf> {
    std::env::var_os("OXACT_IMAGE_CACHE_DIR")
        .filter(|v| !v.is_empty())
        .map(Into::into)
}

/// Produção: separa dos arquivos públicos as variantes do build e o manifest
/// (que só o otimizador serve) e entrega a ele os originais das imagens.
pub(crate) fn production(assets: Vec<Asset>, allow_net: &[String]) -> (Vec<Asset>, ImageService) {
    let mut manifest = BuildManifest::default();
    let mut built = HashMap::new();
    let mut originals: HashMap<String, Bytes> = HashMap::new();
    let mut public = Vec::with_capacity(assets.len());
    for asset in assets {
        if asset.path == MANIFEST_PATH {
            match serde_json::from_slice(&asset.identity) {
                Ok(parsed) => manifest = parsed,
                Err(error) => {
                    tracing::warn!(%error, "manifest de imagens inválido: usando o padrão")
                }
            }
        } else if asset.path.starts_with(VARIANT_PREFIX) {
            built.insert(asset.path, asset.identity);
        } else {
            if asset.content_type.starts_with("image/") {
                originals.insert(asset.path.clone(), asset.identity.clone());
            }
            public.push(asset);
        }
    }
    if !built.is_empty() {
        tracing::info!(variantes = built.len(), "imagens otimizadas no build");
    }
    let service = ImageService::new(ServiceOptions {
        manifest,
        built,
        local: Local::Files(originals),
        allow_net: allow_net.to_vec(),
        disk_cache: disk_cache(),
        threads: None,
    });
    (public, service)
}

/// Dev: as imagens locais vêm do Vite; a configuração, do plugin.
pub(crate) async fn dev(vite_origin: &str, allow_net: &[String]) -> ImageService {
    let config = async {
        let response = reqwest::get(format!("{vite_origin}/__oxact/images-config"))
            .await
            .ok()?;
        let bytes = response.bytes().await.ok()?;
        serde_json::from_slice::<oxact_assets::ImageConfig>(&bytes).ok()
    }
    .await
    .unwrap_or_default();
    ImageService::new(ServiceOptions {
        manifest: BuildManifest {
            config,
            images: HashMap::new(),
        },
        built: HashMap::new(),
        local: Local::Dev {
            origin: vite_origin.to_owned(),
        },
        allow_net: allow_net.to_vec(),
        disk_cache: disk_cache(),
        threads: Some(2),
    })
}
