//! Imagens do oxact (Fase 12).
//!
//! - [`service`]: o endpoint `/_oxact/image`, com cache, pool próprio e as
//!   proteções (allowlist de larguras e qualidades, limite de pixels e de
//!   bytes, `remotePatterns`, IP privado, SVG nunca decodificado).
//! - [`build`]: variantes geradas no `oxact build` e o LQIP dos imports.
//! - [`process`]: decodificar, redimensionar e codificar (AVIF, WebP, JPEG, PNG).

pub mod build;
pub mod config;
pub mod process;
pub mod remote;
pub mod service;

pub use config::{Format, ImageConfig, RemotePattern};
pub use service::{
    BuildManifest, ImageService, Local, MANIFEST_PATH, ServiceOptions, VARIANT_PREFIX, variant_path,
};
