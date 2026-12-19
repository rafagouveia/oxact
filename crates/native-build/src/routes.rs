//! Varre `app/` e gera a tabela de rotas. Porte de `packages/vite/src/routes.ts`
//! (mesmas regras; o teste de paridade compara as duas saídas).

use std::path::{Path, PathBuf};

use anyhow::{Context, bail};
use serde_json::{Value, json};

const EXTENSIONS: [&str; 4] = ["tsx", "ts", "jsx", "js"];

#[derive(Debug, Clone)]
enum Segment {
    Static(String),
    Dynamic(String),
    CatchAll { name: String, optional: bool },
}

impl Segment {
    fn to_json(&self) -> Value {
        match self {
            Self::Static(value) => json!({ "type": "static", "value": value }),
            Self::Dynamic(name) => json!({ "type": "dynamic", "name": name }),
            Self::CatchAll { name, optional } => {
                json!({ "type": "catchall", "name": name, "optional": optional })
            }
        }
    }

    fn display(&self) -> String {
        match self {
            Self::Static(value) => value.clone(),
            Self::Dynamic(name) => format!("[{name}]"),
            Self::CatchAll {
                name,
                optional: true,
            } => format!("[[...{name}]]"),
            Self::CatchAll {
                name,
                optional: false,
            } => format!("[...{name}]"),
        }
    }

    /// Estático > dinâmico > catch-all > fim da rota ([`END`]) > catch-all
    /// opcional: `/docs` é mais específica que `/docs/[[...slug]]`.
    fn score(&self) -> i32 {
        match self {
            Self::Static(_) => 4,
            Self::Dynamic(_) => 3,
            Self::CatchAll {
                optional: false, ..
            } => 2,
            Self::CatchAll { optional: true, .. } => 0,
        }
    }

    /// Parte da chave de conflito (sem o nome do parâmetro).
    fn key(&self) -> String {
        match self {
            Self::Static(value) => value.clone(),
            Self::Dynamic(_) => "[]".into(),
            Self::CatchAll { optional: true, .. } => "[[...]]".into(),
            Self::CatchAll {
                optional: false, ..
            } => "[...]".into(),
        }
    }
}

/// Peso do fim da rota na ordenação.
const END: i32 = 1;

/// Arquivos da raiz de `app/` que viram rotas fixas (metadata).
const METADATA_FILES: [(&str, &str); 3] = [
    ("sitemap", "sitemap.xml"),
    ("robots", "robots.txt"),
    ("manifest", "manifest.webmanifest"),
];

#[derive(Debug, Clone, Default)]
struct Level {
    layout: Option<PathBuf>,
    loading: Option<PathBuf>,
    error: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Page,
    Route,
    File,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Route => "route",
            Self::File => "file",
        }
    }
}

#[derive(Debug)]
struct Route {
    path: String,
    segments: Vec<Segment>,
    levels: Vec<Level>,
    kind: Kind,
    /// `page.tsx`, `route.ts` ou o arquivo de metadata.
    page: PathBuf,
    server: Option<PathBuf>,
}

#[derive(Debug)]
pub struct ScannedApp {
    routes: Vec<Route>,
    root_layout: PathBuf,
    not_found: Option<PathBuf>,
    global_error: Option<PathBuf>,
    forbidden: Option<PathBuf>,
    unauthorized: Option<PathBuf>,
    proxy: Option<PathBuf>,
}

fn find_file(dir: &Path, name: &str) -> Option<PathBuf> {
    EXTENSIONS
        .iter()
        .map(|ext| dir.join(format!("{name}.{ext}")))
        .find(|file| file.is_file())
}

fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn parse_segment(name: &str) -> anyhow::Result<Option<Segment>> {
    if name.len() > 2 && name.starts_with('(') && name.ends_with(')') {
        return Ok(None); // grupo: não entra na URL
    }
    if let Some(inner) = name
        .strip_prefix("[[...")
        .and_then(|rest| rest.strip_suffix("]]"))
        && is_identifier(inner)
    {
        return Ok(Some(Segment::CatchAll {
            name: inner.into(),
            optional: true,
        }));
    }
    if let Some(inner) = name
        .strip_prefix("[...")
        .and_then(|rest| rest.strip_suffix(']'))
        && is_identifier(inner)
    {
        return Ok(Some(Segment::CatchAll {
            name: inner.into(),
            optional: false,
        }));
    }
    if let Some(inner) = name
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        && is_identifier(inner)
    {
        return Ok(Some(Segment::Dynamic(inner.into())));
    }
    if name.contains(['[', ']']) {
        bail!("segmento de rota inválido: \"{name}\"");
    }
    Ok(Some(Segment::Static(name.into())))
}

fn display_path(segments: &[Segment]) -> String {
    let parts: Vec<String> = segments.iter().map(Segment::display).collect();
    format!("/{}", parts.join("/"))
}

/// Chaves que a rota ocupa (as mesmas de `conflictKeys` no plugin): o catch-all
/// opcional também ocupa o caminho do pai e o lugar de um catch-all.
fn conflict_keys(segments: &[Segment]) -> Vec<String> {
    let parts: Vec<String> = segments.iter().map(Segment::key).collect();
    let key = |list: &[String]| format!("/{}", list.join("/"));
    match segments.last() {
        Some(Segment::CatchAll { optional: true, .. }) => {
            let parent = &parts[..parts.len() - 1];
            let mut catchall = parent.to_vec();
            catchall.push("[...]".into());
            vec![key(&parts), key(&catchall), key(parent)]
        }
        _ => vec![key(&parts)],
    }
}

pub fn scan_app(app_dir: &Path) -> anyhow::Result<ScannedApp> {
    let root_layout = find_file(app_dir, "layout").with_context(|| {
        format!(
            "{}/layout.tsx é obrigatório (ele renderiza <html>)",
            app_dir.display()
        )
    })?;
    let mut routes = Vec::new();
    walk(app_dir, app_dir, &[], &[], &mut routes)?;
    let root_level = vec![Level {
        layout: Some(root_layout.clone()),
        ..Level::default()
    }];
    for (name, path) in METADATA_FILES {
        if let Some(file) = find_file(app_dir, name) {
            let segments = vec![Segment::Static(path.into())];
            routes.push(Route {
                path: display_path(&segments),
                segments,
                levels: root_level.clone(),
                kind: Kind::File,
                page: file,
                server: None,
            });
        }
    }

    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (index, route) in routes.iter().enumerate() {
        if let Some(position) = route
            .segments
            .iter()
            .position(|s| matches!(s, Segment::CatchAll { .. }))
            && position != route.segments.len() - 1
        {
            bail!("{}: catch-all precisa ser o último segmento", route.path);
        }
        for key in conflict_keys(&route.segments) {
            if let Some(&other) = seen.get(&key)
                && other != index
            {
                let other = &routes[other];
                let optional = [other, route].into_iter().find(|r| {
                    matches!(
                        r.segments.last(),
                        Some(Segment::CatchAll { optional: true, .. })
                    )
                });
                let detail = optional.map_or(String::new(), |r| {
                    format!(
                        " (o catch-all opcional {} também casa {})",
                        r.path,
                        display_path(&r.segments[..r.segments.len() - 1])
                    )
                });
                bail!(
                    "rotas em conflito para {}: {} e {}{detail}",
                    route.path,
                    rel(app_dir, &other.page),
                    rel(app_dir, &route.page)
                );
            }
            seen.insert(key, index);
        }
    }
    // Ordenação estável, como o `sort` do JS.
    routes.sort_by(|a, b| {
        let (sa, sb): (Vec<i32>, Vec<i32>) = (
            a.segments.iter().map(Segment::score).collect(),
            b.segments.iter().map(Segment::score).collect(),
        );
        for i in 0..sa.len().max(sb.len()) {
            let (x, y) = (
                sa.get(i).copied().unwrap_or(END),
                sb.get(i).copied().unwrap_or(END),
            );
            if x != y {
                return y.cmp(&x);
            }
        }
        std::cmp::Ordering::Equal
    });
    Ok(ScannedApp {
        routes,
        root_layout,
        not_found: find_file(app_dir, "not-found"),
        global_error: find_file(app_dir, "global-error"),
        forbidden: find_file(app_dir, "forbidden"),
        unauthorized: find_file(app_dir, "unauthorized"),
        proxy: find_file(app_dir, "proxy"),
    })
}

fn walk(
    app_dir: &Path,
    dir: &Path,
    segments: &[Segment],
    levels: &[Level],
    routes: &mut Vec<Route>,
) -> anyhow::Result<()> {
    let mut here = levels.to_vec();
    here.push(Level {
        layout: find_file(dir, "layout"),
        loading: find_file(dir, "loading"),
        error: find_file(dir, "error"),
    });
    let page = find_file(dir, "page");
    let handler = find_file(dir, "route");
    match (page, handler) {
        (Some(page), Some(handler)) => bail!(
            "{}: page e route no mesmo segmento ({} e {}); use só um",
            display_path(segments),
            rel(app_dir, &page),
            rel(app_dir, &handler)
        ),
        (Some(page), None) => routes.push(Route {
            path: display_path(segments),
            segments: segments.to_vec(),
            levels: here.clone(),
            kind: Kind::Page,
            page,
            server: find_file(dir, "page.server"),
        }),
        (None, Some(handler)) => routes.push(Route {
            path: display_path(segments),
            segments: segments.to_vec(),
            levels: here.clone(),
            kind: Kind::Route,
            page: handler,
            server: None,
        }),
        (None, None) => {}
    }
    let mut names: Vec<String> = std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    for name in names {
        if name.starts_with('_') || name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let child = dir.join(&name);
        // Rotas paralelas e interceptadas só existem no build com o Vite.
        if name.starts_with('@') || name.starts_with("(.)") || name.starts_with("(..") {
            bail!(
                "{}: rotas paralelas (@slot) e interceptadas ((.), (..), (...)) ainda não são suportadas no build nativo (--native); use o build com o Vite",
                rel(app_dir, &child)
            );
        }
        let mut next = segments.to_vec();
        if let Some(segment) = parse_segment(&name)? {
            next.push(segment);
        }
        walk(app_dir, &child, &next, &here, routes)?;
    }
    Ok(())
}

/// O arquivo exporta `name`? Detecção textual (a mesma de `exportsName`).
fn exports_name(file: Option<&PathBuf>, name: &str) -> bool {
    let Some(source) = file.and_then(|f| std::fs::read_to_string(f).ok()) else {
        return false;
    };
    let declared = ["function", "function*", "const", "let", "var"]
        .iter()
        .any(|kind| {
            ["export ", "export async "].iter().any(|prefix| {
                source
                    .match_indices(&format!("{prefix}{kind} {name}"))
                    .any(|(i, m)| {
                        let after = source[i + m.len()..].chars().next();
                        !after.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
                    })
            })
        });
    declared
        || source.match_indices("export {").any(|(i, _)| {
            source[i..].split_once('}').is_some_and(|(list, _)| {
                list.split([',', '{', ' ', '\n'])
                    .any(|item| item.trim() == name)
            })
        })
}

fn rel(root: &Path, file: &Path) -> String {
    file.strip_prefix(root)
        .unwrap_or(file)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

/// Módulo da tabela de rotas. No servidor os módulos são importados direto; no
/// cliente cada arquivo vira um chunk carregado sob demanda. Route handlers e
/// arquivos de metadata só existem no servidor.
pub fn routes_module(app: &ScannedApp, root: &Path, server: bool) -> String {
    let mut ids: Vec<(PathBuf, String)> = Vec::new();
    let mut imports: Vec<String> = Vec::new();
    let mut reference = |file: Option<&PathBuf>| -> String {
        let Some(file) = file else {
            return "undefined".into();
        };
        if let Some((_, id)) = ids.iter().find(|(f, _)| f == file) {
            return id.clone();
        }
        let id = format!("m{}", ids.len());
        let url = serde_json::to_string(&format!("/{}", rel(root, file))).unwrap_or_default();
        imports.push(if server {
            format!("import * as {id} from {url};")
        } else {
            format!("const {id} = () => import({url});")
        });
        ids.push((file.clone(), id.clone()));
        id
    };
    let files = |list: Vec<Option<&PathBuf>>| -> String {
        let names: Vec<String> = list.into_iter().flatten().map(|f| rel(root, f)).collect();
        serde_json::to_string(&names).unwrap_or_default()
    };

    // O build nativo não avalia `oxact.config.ts`: só o proxy põe o
    // servidor antes de toda navegação.
    let server_first = app.proxy.is_some();
    let mut rendered = Vec::new();
    for route in &app.routes {
        if !server && route.kind != Kind::Page {
            continue;
        }
        let levels: Vec<String> = route
            .levels
            .iter()
            .map(|l| {
                format!(
                    "{{ layout: {}, loading: {}, error: {} }}",
                    reference(l.layout.as_ref()),
                    reference(l.loading.as_ref()),
                    reference(l.error.as_ref())
                )
            })
            .collect();
        let segments: Vec<Value> = route.segments.iter().map(Segment::to_json).collect();
        let head = format!(
            "path: {}, segments: {}",
            serde_json::to_string(&route.path).unwrap_or_default(),
            Value::Array(segments),
        );
        if route.kind != Kind::Page {
            let handler = reference(Some(&route.page));
            rendered.push(format!(
                "{{ {head}, kind: {}, levels: [{}], handler: {handler}, files: [] }}",
                serde_json::to_string(route.kind.name()).unwrap_or_default(),
                levels.join(", "),
            ));
            continue;
        }
        let mut list: Vec<Option<&PathBuf>> = route
            .levels
            .iter()
            .flat_map(|l| [l.layout.as_ref(), l.loading.as_ref(), l.error.as_ref()])
            .collect();
        list.push(Some(&route.page));
        let route_files = files(list);
        let page = reference(Some(&route.page));
        let server_module = if server {
            format!(", server: {}", reference(route.server.as_ref()))
        } else {
            let mut chain: Vec<Option<&PathBuf>> =
                route.levels.iter().map(|l| l.layout.as_ref()).collect();
            let policy = chain.iter().any(|f| exports_name(*f, "policy"));
            chain.push(Some(&route.page));
            let metadata = chain.iter().any(|f| exports_name(*f, "generateMetadata"));
            let has_loader = route.server.is_some() || metadata || policy || server_first;
            format!(", hasLoader: {has_loader}")
        };
        rendered.push(format!(
            "{{ {head}, levels: [{}], page: {page}, files: {route_files}{server_module} }}",
            levels.join(", "),
        ));
    }
    let root_layout = reference(Some(&app.root_layout));
    let not_found = reference(app.not_found.as_ref());
    let global_error = reference(app.global_error.as_ref());
    let forbidden = reference(app.forbidden.as_ref());
    let unauthorized = reference(app.unauthorized.as_ref());
    let proxy = if server {
        reference(app.proxy.as_ref())
    } else {
        "undefined".into()
    };
    let root_files = files(vec![Some(&app.root_layout), app.not_found.as_ref()]);
    let special = format!(
        "{{ globalError: {}, forbidden: {}, unauthorized: {} }}",
        files(vec![app.global_error.as_ref()]),
        files(vec![app.forbidden.as_ref()]),
        files(vec![app.unauthorized.as_ref()]),
    );
    let mut out = imports;
    out.push("export default {".into());
    out.push(format!(
        "  routes: [\n    {}\n  ],",
        rendered.join(",\n    ")
    ));
    out.push(format!("  rootLayout: {root_layout},"));
    out.push(format!("  notFound: {not_found},"));
    out.push(format!("  globalError: {global_error},"));
    out.push(format!("  forbidden: {forbidden},"));
    out.push(format!("  unauthorized: {unauthorized},"));
    if server {
        out.push(format!("  proxy: {proxy},"));
    } else {
        out.push(format!("  serverFirst: {server_first},"));
    }
    out.push(format!("  rootFiles: {root_files},"));
    out.push(format!("  specialFiles: {special},"));
    out.push("};".into());
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(files: &[&str]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rr-native-routes-{}-{}",
            std::process::id(),
            files.join("+").replace(['/', '[', ']', '.', '(', ')'], "_")
        ));
        let _ = std::fs::remove_dir_all(&dir);
        for file in files.iter().chain(&["layout.tsx"]) {
            let path = dir.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "export default function X() { return null; }\n").unwrap();
        }
        dir
    }

    fn error(files: &[&str]) -> String {
        format!("{:#}", scan_app(&app(files)).unwrap_err())
    }

    #[test]
    fn optional_catchall_conflicts_with_the_parent_page() {
        let message = error(&["docs/page.tsx", "docs/[[...slug]]/page.tsx"]);
        assert!(message.contains("rotas em conflito"), "{message}");
        assert!(
            message.contains("catch-all opcional /docs/[[...slug]]"),
            "{message}"
        );
        assert!(error(&["page.tsx", "[[...slug]]/page.tsx"]).contains("rotas em conflito"));
        assert!(error(&["a/[...x]/page.tsx", "a/[[...y]]/page.tsx"]).contains("rotas em conflito"));
        assert!(error(&["a/[x]/page.tsx", "a/[y]/page.tsx"]).contains("rotas em conflito"));
    }

    #[test]
    fn parallel_and_intercepted_routes_are_refused() {
        for dir in [
            "@modal/default.tsx",
            "@m/(.)foto/page.tsx",
            "(...)x/page.tsx",
        ] {
            let message = error(&["layout.tsx", "page.tsx", dir]);
            assert!(message.contains("build nativo"), "{dir}: {message}");
        }
    }

    #[test]
    fn page_and_route_in_the_same_segment() {
        assert!(
            error(&["api/page.tsx", "api/route.ts"]).contains("page e route no mesmo segmento")
        );
    }

    #[test]
    fn order_and_kinds() {
        let scanned = scan_app(&app(&[
            "page.tsx",
            "docs/[[...slug]]/page.tsx",
            "docs/guia/page.tsx",
            "api/eco/route.ts",
            "sitemap.ts",
            "proxy.ts",
        ]))
        .unwrap();
        let order: Vec<(&str, Kind)> = scanned
            .routes
            .iter()
            .map(|r| (r.path.as_str(), r.kind))
            .collect();
        assert_eq!(
            order,
            vec![
                ("/api/eco", Kind::Route),
                ("/docs/guia", Kind::Page),
                ("/sitemap.xml", Kind::File),
                ("/docs/[[...slug]]", Kind::Page),
                ("/", Kind::Page),
            ]
        );
        assert!(scanned.proxy.is_some());
        let client = routes_module(&scanned, std::path::Path::new("/"), false);
        assert!(
            !client.contains("/api/eco"),
            "route handlers ficam fora do cliente"
        );
        assert!(client.contains("serverFirst: true"));
        let server = routes_module(&scanned, std::path::Path::new("/"), true);
        assert!(server.contains("kind: \"route\""));
        assert!(server.contains("proxy: m"));
    }

    #[test]
    fn detects_exports() {
        let dir = app(&[]);
        let file = dir.join("x.ts");
        std::fs::write(
            &file,
            "export const policy = {};\nexport async function generateMetadata() {}\n",
        )
        .unwrap();
        assert!(exports_name(Some(&file), "policy"));
        assert!(exports_name(Some(&file), "generateMetadata"));
        assert!(!exports_name(Some(&file), "polic"));
        std::fs::write(&file, "const a = 1; export { a as b, policy };").unwrap();
        assert!(exports_name(Some(&file), "policy"));
    }
}
