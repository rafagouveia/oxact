//! Módulos `"use server"` (ADR-0003). Porte de `packages/vite/src/use-server.ts`:
//! no servidor o código fica e cada export é registrado com um id estável; no
//! cliente o módulo vira stubs que chamam o servidor.

use anyhow::bail;
use base64::Engine;
use oxc::allocator::Allocator;
use oxc::ast::ast::{BindingPattern, Declaration, ModuleExportName, Statement};
use oxc::parser::Parser;
use oxc::span::SourceType;
use sha2::Digest;

/// Mesmo id do plugin do Vite: sha256(`arquivo#nome`) em base64url, 16 chars.
pub fn action_id(file: &str, name: &str) -> String {
    let digest = sha2::Sha256::digest(format!("{file}#{name}").as_bytes());
    let mut id = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest);
    id.truncate(16);
    id
}

struct Binding {
    exported: String,
    local: String,
}

fn export_name(name: &ModuleExportName<'_>) -> String {
    match name {
        ModuleExportName::IdentifierName(id) => id.name.to_string(),
        ModuleExportName::IdentifierReference(id) => id.name.to_string(),
        ModuleExportName::StringLiteral(literal) => literal.value.display().to_string(),
    }
}

/// `Some(bindings)` se o módulo começa com `"use server"`.
fn analyze(code: &str, file: &str) -> anyhow::Result<Option<Vec<Binding>>> {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(file).unwrap_or_else(|_| SourceType::tsx());
    let parsed = Parser::new(&allocator, code, source_type).parse();
    if parsed.diagnostics.has_errors() {
        bail!("{file}: erro de sintaxe ao procurar \"use server\"");
    }
    let program = parsed.program;
    if !program
        .directives
        .iter()
        .any(|d| d.directive.as_str() == "use server")
    {
        return Ok(None);
    }
    let fail = |message: &str| -> anyhow::Result<Option<Vec<Binding>>> {
        bail!("{file}: {message} em módulo \"use server\"; use `export const nome = action(...)`")
    };
    let mut bindings = Vec::new();
    for statement in &program.body {
        match statement {
            Statement::ExportDefaultDeclaration(_) => {
                return fail("export default não é suportado");
            }
            Statement::ExportAllDeclaration(_) => return fail("export * não é suportado"),
            Statement::ExportFromDeclaration(_) => {
                return fail("reexportar de outro módulo não é suportado");
            }
            Statement::ExportDeclaration(export) => match &export.declaration {
                Declaration::VariableDeclaration(declaration) => {
                    for declarator in &declaration.declarations {
                        let BindingPattern::BindingIdentifier(id) = &declarator.id else {
                            return fail("desestruturação no export não é suportada");
                        };
                        bindings.push(Binding {
                            exported: id.name.to_string(),
                            local: id.name.to_string(),
                        });
                    }
                }
                Declaration::FunctionDeclaration(function) => {
                    if let Some(id) = &function.id {
                        bindings.push(Binding {
                            exported: id.name.to_string(),
                            local: id.name.to_string(),
                        });
                    }
                }
                Declaration::ClassDeclaration(class) => {
                    if let Some(id) = &class.id {
                        bindings.push(Binding {
                            exported: id.name.to_string(),
                            local: id.name.to_string(),
                        });
                    }
                }
                // Tipos somem na compilação.
                _ => {}
            },
            Statement::ExportNamedDeclaration(export) => {
                if export.export_kind.is_type() {
                    continue;
                }
                for specifier in &export.specifiers {
                    if specifier.export_kind.is_type() {
                        continue;
                    }
                    bindings.push(Binding {
                        exported: export_name(&specifier.exported),
                        local: export_name(&specifier.local),
                    });
                }
            }
            _ => {}
        }
    }
    Ok(Some(bindings))
}

/// Código transformado, ou `None` se o módulo não é `"use server"`.
pub fn transform(code: &str, file: &str, server: bool) -> anyhow::Result<Option<String>> {
    if !code.contains("use server") {
        return Ok(None);
    }
    let Some(bindings) = analyze(code, file)? else {
        return Ok(None);
    };
    let quote = |value: &str| serde_json::to_string(value).unwrap_or_default();
    if server {
        let entries: Vec<String> = bindings
            .iter()
            .map(|b| {
                format!(
                    "{}: [{}, {}]",
                    quote(&action_id(file, &b.exported)),
                    quote(&b.exported),
                    b.local
                )
            })
            .collect();
        return Ok(Some(format!(
            "{code}\nimport {{ registerActions as __oxact_registerActions }} from \"@oxact/server/actions\";\n__oxact_registerActions({}, {{ {} }});\n",
            quote(file),
            entries.join(", ")
        )));
    }
    let mut out =
        vec![r#"import { createServerReference } from "@oxact/client/actions";"#.to_owned()];
    for b in &bindings {
        out.push(format!(
            "export const {} = /*#__PURE__*/ createServerReference({}, {});",
            b.exported,
            quote(&action_id(file, &b.exported)),
            quote(&b.exported)
        ));
    }
    out.push(String::new());
    Ok(Some(out.join("\n")))
}
