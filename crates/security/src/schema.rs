//! Validação do payload contra o JSON Schema gerado do schema Zod da action.

use serde::Serialize;

pub struct Schema(jsonschema::Validator);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Issue {
    /// Caminho JSON Pointer do campo (ex.: `/titulo`).
    pub path: String,
    pub message: String,
}

/// Limite de issues devolvidas, para a resposta não crescer com o payload.
const MAX_ISSUES: usize = 20;

impl Schema {
    pub fn compile(schema: &serde_json::Value) -> Result<Self, String> {
        jsonschema::validator_for(schema)
            .map(Self)
            .map_err(|e| format!("JSON Schema inválido: {e}"))
    }

    pub fn validate(&self, value: &serde_json::Value) -> Result<(), Vec<Issue>> {
        let issues: Vec<Issue> = self
            .0
            .iter_errors(value)
            .take(MAX_ISSUES)
            .map(|error| Issue {
                path: error.instance_path().to_string(),
                message: error.to_string(),
            })
            .collect();
        if issues.is_empty() {
            Ok(())
        } else {
            Err(issues)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_like_zod_output() {
        let schema = Schema::compile(&json!({
            "type": "object",
            "properties": { "titulo": { "type": "string", "minLength": 1, "maxLength": 5 } },
            "required": ["titulo"],
            "additionalProperties": false
        }))
        .unwrap();
        assert_eq!(schema.validate(&json!({ "titulo": "ok" })), Ok(()));
        let issues = schema
            .validate(&json!({ "titulo": "", "extra": 1 }))
            .unwrap_err();
        assert!(issues.iter().any(|i| i.path == "/titulo"));
        assert!(issues.len() >= 2, "{issues:?}");
        assert!(schema.validate(&json!("texto")).is_err());
    }
}
