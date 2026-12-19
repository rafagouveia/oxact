//! Upload em server actions: `multipart/form-data` lido em streaming.
//!
//! Só roda depois do portão das actions (CSRF, sessão, policy e rate limit):
//! até lá nenhum byte do corpo foi lido. Os limites vêm de
//! `action({ upload: { maxBytes, maxFiles, types } })`. O tipo de cada arquivo
//! sai do conteúdo (magic bytes), nunca do header que o cliente mandou, e cada
//! arquivo vai para uma pasta temporária própria da requisição, apagada
//! quando a action termina. O JS lê sob demanda, por token
//! (`oxact_runtime::upload`).

use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::http::StatusCode;
use futures::TryStreamExt;
use oxact_runtime::upload::{UploadToken, register};
use oxact_security::sniff;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::io::AsyncWriteExt;

/// Teto dos campos de texto somados (o que não é arquivo).
pub(crate) const FIELDS_LIMIT: u64 = 1024 * 1024;
/// Teto de um campo de texto.
const FIELD_LIMIT: u64 = 64 * 1024;
/// Partes (campos + arquivos) aceitas numa requisição.
const MAX_PARTS: usize = 1000;

/// `upload` de uma action, como o JS o declara.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadPolicy {
    #[serde(default = "default_max_bytes")]
    pub max_bytes: u64,
    #[serde(default = "default_max_files")]
    pub max_files: usize,
    /// Tipos aceitos (`image/png`, `image/*`). Sem lista, qualquer um.
    #[serde(default)]
    pub types: Option<Vec<String>>,
}

fn default_max_bytes() -> u64 {
    10 * 1024 * 1024
}

fn default_max_files() -> usize {
    10
}

/// Campo do schema que recebe arquivo (`z.file()`, `z.array(z.file())`).
#[derive(Debug, Clone)]
pub(crate) struct FileField {
    pub name: String,
    pub multiple: bool,
}

fn is_binary(schema: &Value) -> bool {
    schema.get("format").and_then(Value::as_str) == Some("binary")
        || schema.get("contentEncoding").and_then(Value::as_str) == Some("binary")
}

/// Os campos de arquivo do JSON Schema da action (o Zod gera
/// `format: "binary"` para `z.file()`).
pub(crate) fn file_fields(schema: &Value) -> Vec<FileField> {
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
        return Vec::new();
    };
    properties
        .iter()
        .filter_map(|(name, property)| {
            let multiple = property.get("type").and_then(Value::as_str) == Some("array");
            let item = if multiple {
                property.get("items")?
            } else {
                property
            };
            is_binary(item).then(|| FileField {
                name: name.clone(),
                multiple,
            })
        })
        .collect()
}

/// O schema sem os campos de arquivo: o Rust valida só os campos de texto;
/// os arquivos são checados aqui (limites e tipo) e pelo schema no JS.
pub(crate) fn without_files(schema: &Value, fields: &[FileField]) -> Value {
    let mut schema = schema.clone();
    let is_file = |name: &str| fields.iter().any(|f| f.name == name);
    if let Some(properties) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        properties.retain(|name, _| !is_file(name));
    }
    if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
        required.retain(|name| name.as_str().is_none_or(|n| !is_file(n)));
    }
    schema
}

/// Por que o upload foi recusado.
#[derive(Debug)]
pub(crate) enum UploadError {
    TooLarge(String),
    TooManyFiles(usize),
    /// O conteúdo não é de um tipo aceito.
    Type {
        field: String,
        found: String,
    },
    /// Arquivo num campo de texto, ou texto num campo de arquivo.
    Unexpected(String),
    Bad(String),
    Io(std::io::Error),
}

impl UploadError {
    /// Status, código (o mesmo do `ActionError` do cliente), mensagem e issues.
    pub(crate) fn parts(&self) -> (StatusCode, &'static str, String, Option<Value>) {
        match self {
            UploadError::TooLarge(message) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                message.clone(),
                None,
            ),
            UploadError::TooManyFiles(max) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                format!("no máximo {max} arquivo(s)"),
                None,
            ),
            UploadError::Type { field, found } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "validation",
                "tipo de arquivo não aceito".into(),
                Some(
                    json!([{ "path": format!("/{field}"), "message": format!("tipo de arquivo não aceito ({found})") }]),
                ),
            ),
            UploadError::Unexpected(field) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "validation",
                "dados inválidos".into(),
                Some(json!([{ "path": format!("/{field}"), "message": "campo inesperado" }])),
            ),
            UploadError::Bad(message) => (
                StatusCode::BAD_REQUEST,
                "bad_request",
                message.clone(),
                None,
            ),
            UploadError::Io(error) => {
                tracing::error!(%error, "upload: falha ao gravar o arquivo temporário");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "erro interno".into(),
                    None,
                )
            }
        }
    }
}

impl From<std::io::Error> for UploadError {
    fn from(error: std::io::Error) -> Self {
        UploadError::Io(error)
    }
}

/// Pasta temporária de uma requisição; apagada no `drop`.
pub(crate) struct TempDir(PathBuf);

impl TempDir {
    fn create() -> std::io::Result<Self> {
        let base = std::env::temp_dir().join("oxact-uploads");
        std::fs::create_dir_all(&base)?;
        // Base64 do nonce sem `/` e `+`, para virar nome de pasta.
        let name: String = oxact_security::nonce()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let dir = base.join(name);
        let builder = &mut std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(builder, 0o700);
        builder.create(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(%error, dir = %self.0.display(), "upload: pasta temporária não foi apagada");
        }
    }
}

/// Um arquivo recebido, já em disco.
pub(crate) struct StoredFile {
    field: String,
    multiple: bool,
    name: String,
    mime: String,
    size: u64,
    token: UploadToken,
}

/// O corpo inteiro: campos de texto e arquivos. Enquanto existir, os
/// arquivos estão em disco e o JS consegue lê-los.
pub(crate) struct Received {
    pub fields: Map<String, Value>,
    files: Vec<StoredFile>,
    _dir: Option<TempDir>,
}

impl Received {
    /// O que o JS recebe para montar os `File`.
    pub(crate) fn files_json(&self) -> Value {
        Value::Array(
            self.files
                .iter()
                .map(|f| {
                    json!({
                        "field": f.field,
                        "multiple": f.multiple,
                        "name": f.name,
                        "type": f.mime,
                        "size": f.size,
                        "token": f.token.as_str(),
                    })
                })
                .collect(),
        )
    }

    #[cfg(test)]
    pub(crate) fn file_count(&self) -> usize {
        self.files.len()
    }
}

/// Campo repetido vira lista, como o `FormData` do cliente.
pub(crate) fn push_field(fields: &mut Map<String, Value>, name: String, value: String) {
    // Campo oculto com o id da action (formulário sem JS).
    if name.starts_with("$ACTION_ID_") {
        return;
    }
    match fields.get_mut(&name) {
        None => {
            fields.insert(name, Value::String(value));
        }
        Some(Value::Array(list)) => list.push(Value::String(value)),
        Some(existing) => {
            let first = existing.take();
            *existing = Value::Array(vec![first, Value::String(value)]);
        }
    }
}

/// Só o nome do arquivo, sem caminho nem caracteres de controle.
fn clean_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    base.chars().filter(|c| !c.is_control()).take(255).collect()
}

/// O leitor de `multipart/form-data` do corpo, com o teto de bytes total.
pub(crate) fn multipart(
    body: Body,
    content_type: &str,
    max_files_bytes: u64,
) -> Result<multer::Multipart<'static>, UploadError> {
    let boundary = multer::parse_boundary(content_type)
        .map_err(|_| UploadError::Bad("multipart sem boundary".into()))?;
    let constraints = multer::Constraints::new().size_limit(
        multer::SizeLimit::new().whole_stream(max_files_bytes + FIELDS_LIMIT + 64 * 1024),
    );
    let stream = body.into_data_stream().map_err(std::io::Error::other);
    Ok(multer::Multipart::with_constraints(
        stream,
        boundary,
        constraints,
    ))
}

/// O primeiro campo, se for de texto e curto (o id da action do formulário
/// sem JS vem antes de tudo). Lê só esse pedaço do corpo.
pub(crate) async fn first_field(
    multipart: &mut multer::Multipart<'static>,
) -> Result<Option<(String, String)>, UploadError> {
    let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| multer_error(&e, 0))?
    else {
        return Ok(None);
    };
    if field.file_name().is_some() {
        return Ok(None);
    }
    let name = field.name().unwrap_or_default().to_owned();
    let mut value = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(|e| multer_error(&e, 0))? {
        value.extend_from_slice(&chunk);
        if value.len() > 512 {
            return Ok(None);
        }
    }
    Ok(Some((name, String::from_utf8_lossy(&value).into_owned())))
}

/// Lê o resto do `multipart/form-data` em streaming. `fields` são campos já
/// lidos (o formulário sem JS lê o id da action antes do portão).
pub(crate) async fn receive(
    multipart: multer::Multipart<'static>,
    policy: Option<&UploadPolicy>,
    file_fields: &[FileField],
    fields: Map<String, Value>,
) -> Result<Received, UploadError> {
    receive_partial(multipart, policy, file_fields, fields)
        .await
        .map_err(|(error, _)| error)
}

/// Como [`receive`], mas num erro devolve também os campos de texto lidos até
/// ali (o formulário sem JS precisa da chave do `useActionState`).
pub(crate) async fn receive_partial(
    multipart: multer::Multipart<'static>,
    policy: Option<&UploadPolicy>,
    file_fields: &[FileField],
    mut fields: Map<String, Value>,
) -> Result<Received, (UploadError, Map<String, Value>)> {
    let mut dir = None;
    let mut files = Vec::new();
    match read_parts(
        multipart,
        policy,
        file_fields,
        &mut fields,
        &mut dir,
        &mut files,
    )
    .await
    {
        Ok(()) => Ok(Received {
            fields,
            files,
            _dir: dir,
        }),
        Err(error) => Err((error, fields)),
    }
}

async fn read_parts(
    mut multipart: multer::Multipart<'static>,
    policy: Option<&UploadPolicy>,
    file_fields: &[FileField],
    fields: &mut Map<String, Value>,
    dir: &mut Option<TempDir>,
    files: &mut Vec<StoredFile>,
) -> Result<(), UploadError> {
    let max_files_bytes = policy.map_or(0, |p| p.max_bytes);
    let too_large =
        |limit: u64| UploadError::TooLarge(format!("arquivos acima de {} KiB", limit / 1024));
    let mut files_bytes = 0u64;
    let mut fields_bytes = 0u64;
    let mut parts = 0usize;
    loop {
        let next = multipart
            .next_field()
            .await
            .map_err(|e| multer_error(&e, max_files_bytes))?;
        let Some(mut field) = next else { break };
        parts += 1;
        if parts > MAX_PARTS {
            return Err(UploadError::Bad("partes demais no formulário".into()));
        }
        let name = field.name().unwrap_or_default().to_owned();
        let file_name = field.file_name().map(clean_name);
        let target = file_fields.iter().find(|f| f.name == name);

        let Some(file_name) = file_name else {
            // Campo de texto.
            if target.is_some() {
                return Err(UploadError::Unexpected(name));
            }
            let mut text = Vec::new();
            while let Some(chunk) = field
                .chunk()
                .await
                .map_err(|e| multer_error(&e, max_files_bytes))?
            {
                fields_bytes += chunk.len() as u64;
                if text.len() as u64 + chunk.len() as u64 > FIELD_LIMIT
                    || fields_bytes > FIELDS_LIMIT
                {
                    return Err(UploadError::TooLarge(
                        "campos de texto grandes demais".into(),
                    ));
                }
                text.extend_from_slice(&chunk);
            }
            let text = String::from_utf8(text)
                .map_err(|_| UploadError::Bad(format!("campo {name}: texto que não é UTF-8")))?;
            push_field(fields, name, text);
            continue;
        };

        // Arquivo.
        let (Some(policy), Some(target)) = (policy, target) else {
            // `<input type="file">` vazio: o navegador manda a parte sem nome.
            if file_name.is_empty() {
                drain(&mut field, max_files_bytes).await?;
                continue;
            }
            return Err(UploadError::Unexpected(name));
        };
        let mut head = Vec::with_capacity(sniff::SNIFF_LEN);
        let mut writer: Option<(tokio::fs::File, PathBuf)> = None;
        let mut size = 0u64;
        let mut checked = None;
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|e| multer_error(&e, max_files_bytes))?
        {
            if chunk.is_empty() {
                continue;
            }
            size += chunk.len() as u64;
            files_bytes += chunk.len() as u64;
            if files_bytes > policy.max_bytes {
                return Err(too_large(policy.max_bytes));
            }
            if writer.is_none() {
                if files.len() >= policy.max_files {
                    return Err(UploadError::TooManyFiles(policy.max_files));
                }
                let dir = match dir {
                    Some(dir) => &*dir,
                    None => &*dir.insert(TempDir::create()?),
                };
                let path = dir.path().join(files.len().to_string());
                let file = tokio::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&path)
                    .await?;
                writer = Some((file, path));
            }
            if checked.is_none() {
                let take = (sniff::SNIFF_LEN - head.len()).min(chunk.len());
                head.extend_from_slice(&chunk[..take]);
                if head.len() >= sniff::SNIFF_LEN {
                    checked = Some(check_type(&head, policy, &name)?);
                }
            }
            if let Some((file, _)) = writer.as_mut() {
                file.write_all(&chunk).await?;
            }
        }
        let Some((mut file, path)) = writer else {
            // Arquivo vazio (ou input sem arquivo): não entra.
            continue;
        };
        file.flush().await?;
        drop(file);
        let mime = match checked {
            Some(mime) => mime,
            None => check_type(&head, policy, &name)?,
        };
        files.push(StoredFile {
            field: name,
            multiple: target.multiple,
            name: file_name,
            mime,
            size,
            token: register(path, size),
        });
    }
    Ok(())
}

async fn drain(field: &mut multer::Field<'_>, limit: u64) -> Result<(), UploadError> {
    while let Some(chunk) = field.chunk().await.map_err(|e| multer_error(&e, limit))? {
        if !chunk.is_empty() {
            return Err(UploadError::Unexpected(
                field.name().unwrap_or_default().to_owned(),
            ));
        }
    }
    Ok(())
}

/// O tipo que o conteúdo indica, se a action o aceita.
fn check_type(head: &[u8], policy: &UploadPolicy, field: &str) -> Result<String, UploadError> {
    let found = sniff::sniff(head);
    match &policy.types {
        None => Ok(found.unwrap_or("application/octet-stream").to_owned()),
        Some(types) => match found {
            Some(mime) if sniff::allowed(mime, types) => Ok(mime.to_owned()),
            other => Err(UploadError::Type {
                field: field.to_owned(),
                found: other.unwrap_or("desconhecido").to_owned(),
            }),
        },
    }
}

fn multer_error(error: &multer::Error, limit: u64) -> UploadError {
    match error {
        multer::Error::StreamSizeExceeded { .. } | multer::Error::FieldSizeExceeded { .. } => {
            UploadError::TooLarge(format!(
                "corpo acima de {} KiB",
                (limit + FIELDS_LIMIT) / 1024
            ))
        }
        other => UploadError::Bad(format!("multipart inválido: {other}")),
    }
}

/// Corpo `application/x-www-form-urlencoded` (formulário sem JS).
pub(crate) fn parse_urlencoded(body: &[u8]) -> Map<String, Value> {
    let mut fields = Map::new();
    for (name, value) in form_urlencoded::parse(body) {
        push_field(&mut fields, name.into_owned(), value.into_owned());
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(parts: &[(&str, Option<&str>, &[u8])]) -> (String, Body) {
        let boundary = "XyZ";
        let mut body = Vec::new();
        for (name, file, data) in parts {
            body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
            match file {
                Some(file) => body.extend_from_slice(
                    format!("Content-Disposition: form-data; name=\"{name}\"; filename=\"{file}\"\r\nContent-Type: image/png\r\n\r\n").as_bytes(),
                ),
                None => body.extend_from_slice(
                    format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
                ),
            }
            body.extend_from_slice(data);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
        (
            format!("multipart/form-data; boundary={boundary}"),
            Body::from(body),
        )
    }

    fn policy(max_bytes: u64, max_files: usize, types: &[&str]) -> UploadPolicy {
        UploadPolicy {
            max_bytes,
            max_files,
            types: Some(types.iter().map(|t| (*t).to_owned()).collect()),
        }
    }

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR rest of the image";

    fn foto() -> Vec<FileField> {
        vec![FileField {
            name: "foto".into(),
            multiple: false,
        }]
    }

    #[test]
    fn schema_split() {
        let schema = json!({
            "type": "object",
            "properties": {
                "titulo": { "type": "string" },
                "foto": { "type": "string", "format": "binary", "contentEncoding": "binary" },
                "anexos": { "type": "array", "items": { "type": "string", "format": "binary" } }
            },
            "required": ["titulo", "foto"],
            "additionalProperties": false
        });
        let fields = file_fields(&schema);
        let mut names: Vec<_> = fields
            .iter()
            .map(|f| (f.name.as_str(), f.multiple))
            .collect();
        names.sort_unstable();
        assert_eq!(names, [("anexos", true), ("foto", false)]);
        let rest = without_files(&schema, &fields);
        assert_eq!(rest["properties"].as_object().unwrap().len(), 1);
        assert_eq!(rest["required"], json!(["titulo"]));
    }

    #[tokio::test]
    async fn stores_files_and_reads_fields() {
        let (ct, body) = form(&[("titulo", None, b"oi"), ("foto", Some("../../a.png"), PNG)]);
        let received = receive(
            multipart(body, &ct, 1 << 20).unwrap(),
            Some(&policy(1024, 1, &["image/*"])),
            &foto(),
            Map::new(),
        )
        .await
        .unwrap();
        assert_eq!(received.fields["titulo"], "oi");
        let files = received.files_json();
        assert_eq!(files[0]["name"], "a.png", "sem o caminho");
        assert_eq!(files[0]["type"], "image/png");
        assert_eq!(files[0]["size"], PNG.len());
        let dir = received._dir.as_ref().unwrap().path().to_owned();
        assert!(dir.join("0").exists());
        drop(received);
        assert!(!dir.exists(), "a pasta temporária some com a requisição");
    }

    #[tokio::test]
    async fn type_comes_from_the_bytes() {
        // Header diz image/png, os bytes são um PDF.
        let (ct, body) = form(&[("foto", Some("a.png"), b"%PDF-1.7 ...")]);
        let error = receive(
            multipart(body, &ct, 1 << 20).unwrap(),
            Some(&policy(1024, 1, &["image/*"])),
            &foto(),
            Map::new(),
        )
        .await
        .err()
        .unwrap();
        assert!(matches!(error, UploadError::Type { ref found, .. } if found == "application/pdf"));
    }

    #[tokio::test]
    async fn limits() {
        let (ct, body) = form(&[("foto", Some("a.png"), &[b'x'; 2048])]);
        let error = receive(
            multipart(body, &ct, 1 << 20).unwrap(),
            Some(&policy(1024, 1, &["*/*"])),
            &foto(),
            Map::new(),
        )
        .await
        .err()
        .unwrap();
        assert_eq!(error.parts().0, StatusCode::PAYLOAD_TOO_LARGE);

        let many = vec![FileField {
            name: "foto".into(),
            multiple: true,
        }];
        let (ct, body) = form(&[("foto", Some("a.png"), PNG), ("foto", Some("b.png"), PNG)]);
        let error = receive(
            multipart(body, &ct, 1 << 20).unwrap(),
            Some(&policy(1024, 1, &["image/png"])),
            &many,
            Map::new(),
        )
        .await
        .err()
        .unwrap();
        assert!(matches!(error, UploadError::TooManyFiles(1)));

        // Arquivo num campo que não é de arquivo.
        let (ct, body) = form(&[("titulo", Some("a.png"), PNG)]);
        let error = receive(
            multipart(body, &ct, 1 << 20).unwrap(),
            Some(&policy(1024, 1, &["*/*"])),
            &foto(),
            Map::new(),
        )
        .await
        .err()
        .unwrap();
        assert!(matches!(error, UploadError::Unexpected(ref f) if f == "titulo"));
    }

    #[tokio::test]
    async fn empty_file_input_is_ignored() {
        let (ct, body) = form(&[
            ("foto", Some(""), b""),
            ("a", None, b"1"),
            ("a", None, b"2"),
        ]);
        let received = receive(
            multipart(body, &ct, 1 << 20).unwrap(),
            Some(&policy(1024, 1, &["*/*"])),
            &foto(),
            Map::new(),
        )
        .await
        .unwrap();
        assert_eq!(received.file_count(), 0);
        assert_eq!(received.fields["a"], json!(["1", "2"]));
    }

    #[test]
    fn urlencoded() {
        let fields =
            parse_urlencoded(b"%24ACTION_ID_abc=&titulo=ol%C3%A1+mundo&t=1&t=2&%24ACTION_KEY=k1");
        assert_eq!(fields.get("$ACTION_ID_abc"), None);
        assert_eq!(
            fields["$ACTION_KEY"], "k1",
            "a chave do estado fica para o formulário"
        );
        assert_eq!(fields["titulo"], "olá mundo");
        assert_eq!(fields["t"], json!(["1", "2"]));
    }
}
