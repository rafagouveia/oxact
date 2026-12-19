//! O snapshot do V8 é gerado num subprocesso (`oxact __snapshot`).

use std::process::Command;

#[test]
fn snapshot_accepts_intl_objects_created_at_module_level() {
    // Formatadores no nível do módulo, alcançáveis pelo handler: o V8 não
    // serializa os objetos ICU, então eles precisam nascer preguiçosos.
    let dir = std::env::temp_dir().join(format!("oxact-snapshot-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let bundle = dir.join("entry.js");
    let out = dir.join("snapshot.bin");
    std::fs::write(
        &bundle,
        r#"
        const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
        const data = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" });
        const ordem = new Intl.Collator("pt-BR");
        const texto = (1234.5).toLocaleString("pt-BR");
        globalThis.__oxact_handler = () => [brl.format(1), data.format(0), ordem.compare("a", "b"), texto];
        "#,
    )
    .unwrap();

    let status = Command::new(env!("CARGO_BIN_EXE_oxact"))
        .arg("__snapshot")
        .arg(&bundle)
        .arg(&out)
        .status()
        .unwrap();
    assert!(status.success(), "o snapshot falhou: {status}");
    assert!(std::fs::metadata(&out).unwrap().len() > 0);
    let _ = std::fs::remove_dir_all(&dir);
}
