//! `oxact migrate <pasta-next>`: o codemod é JS (`@oxact/migrate`) e
//! roda no Node; este subcomando só acha o script e repassa os argumentos.

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, bail};

const SCRIPT: &str = "bin/oxact-migrate.js";

/// O script do codemod: `OXACT_MIGRATE`, o `node_modules` da pasta atual
/// (ou de cima) ou o clone do framework onde o binário foi compilado.
fn script() -> anyhow::Result<PathBuf> {
    if let Some(path) = std::env::var_os("OXACT_MIGRATE").filter(|p| !p.is_empty()) {
        return Ok(path.into());
    }
    let cwd = std::env::current_dir()?;
    let installed = cwd
        .ancestors()
        .map(|dir| dir.join("node_modules/@oxact/migrate").join(SCRIPT))
        .find(|path| path.is_file());
    if let Some(path) = installed {
        return Ok(path);
    }
    // `target/{debug,release}/oxact` num clone: `packages/migrate` fica dois níveis acima.
    let exe = std::env::current_exe()?;
    let clone = exe
        .ancestors()
        .map(|dir| dir.join("packages/migrate").join(SCRIPT))
        .find(|path| path.is_file());
    clone.context("@oxact/migrate não encontrado: rode `npx @oxact/migrate <pasta>`")
}

pub fn run(args: &[String]) -> anyhow::Result<()> {
    let script = script()?;
    let runtime = oxact_server::js_runtime()?;
    let status = Command::new(&runtime)
        .arg(&script)
        .args(args)
        .status()
        .with_context(|| format!("rodando {} com {}", display(&script), runtime.display()))?;
    match status.code() {
        Some(0) => Ok(()),
        // 1: o relatório tem bloqueios (já impresso); o código de saída segue.
        Some(code) => std::process::exit(code),
        None => bail!("o codemod foi interrompido ({status})"),
    }
}

fn display(path: &Path) -> String {
    path.display().to_string()
}
