//! The built web viewport: static files, the single-page-app fallback and the name of the bundle `index.html` runs.

use std::path::{Component, Path, PathBuf};

use axum::extract::State;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::AppState;

/// Where the built viewport lives. Whether to serve it is decided once at boot (an `index.html` was there); the bundle name is read live.
#[derive(Clone)]
pub struct WebDist {
    pub root: PathBuf,
    pub serve: bool,
}

/// Fastify's 400 for a request `send` refuses.
static BAD_REQUEST_BODY: LazyLock<Value> = LazyLock::new(|| json!({ "statusCode": 400, "error": "Bad Request", "message": "Bad Request" }));

const RESERVED_PREFIXES: [&str; 5] = ["/api", "/ws", "/mcp", "/internal", "/oauth"];

fn is_reserved(path: &str) -> bool {
    RESERVED_PREFIXES.iter().any(|p| path == *p || path.strip_prefix(p).is_some_and(|rest| rest.starts_with('/')))
}

/// Decodes `%XX` escapes once. `None` when the result is not UTF-8.
fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| char::from(b).to_digit(16);
        match (bytes[i], bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(hi), Some(lo)) => {
                out.push(u8::try_from(hi * 16 + lo).ok()?);
                i += 3;
            }
            (b, _, _) => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// The file a request path names under the dist, as relative segments, or `None` when the path could leave the dist or names a dotfile.
/// A backslash, a colon (a drive letter or a stream), a NUL and any `.`/`..` or dot-leading segment are all refused, on every platform.
fn relative_segments(request_path: &str) -> Option<Vec<String>> {
    let decoded = percent_decode(request_path)?;
    if decoded.contains(['\0', '\\', ':']) {
        return None;
    }
    let segments: Vec<String> = decoded.split('/').filter(|s| !s.is_empty()).map(str::to_owned).collect();
    segments.iter().all(|s| !s.starts_with('.')).then_some(segments)
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("txt") => "text/plain; charset=utf-8",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// The regular file `request_path` names inside `root` (a directory names its `index.html`), after symlinks are resolved and the result is
/// checked to still sit inside the root. `None` for anything else.
async fn find_file(root: &Path, request_path: &str) -> Option<PathBuf> {
    let segments = relative_segments(request_path)?;
    let canonical_root = tokio::fs::canonicalize(root).await.ok()?;
    let mut candidate = canonical_root.clone();
    candidate.extend(&segments);
    if tokio::fs::metadata(&candidate).await.ok()?.is_dir() {
        candidate.push("index.html");
    } else if request_path.ends_with('/') {
        // a trailing slash names a directory: on a file it is a miss, as `send` answers
        return None;
    }
    let resolved = tokio::fs::canonicalize(&candidate).await.ok()?;
    // the dotfile rule is checked again on the resolved path: a Windows 8.3 short name (`ENV~1`) or a link inside the dist can name a dotfile
    let inside = resolved.strip_prefix(&canonical_root).ok()?.components().all(|c| match c {
        Component::Normal(name) => !name.to_string_lossy().starts_with('.'),
        _ => false,
    });
    (inside && tokio::fs::metadata(&resolved).await.ok()?.is_file()).then_some(resolved)
}

/// `send`'s weak validator: `W/"<size hex>-<mtime ms hex>"`.
fn etag(size: u64, modified: SystemTime) -> String {
    let ms = modified.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    format!("W/\"{size:x}-{ms:x}\"")
}

/// `send`'s freshness rule: `Cache-Control: no-cache` is never fresh; `If-None-Match` decides alone when present (`*`, or a listed tag equal to the
/// validator with or without its `W/`); else `If-Modified-Since` at or after `Last-Modified` is fresh.
fn is_fresh(request: &HeaderMap, etag: &str, last_modified: &str) -> bool {
    let text = |name| request.get(name).and_then(|v| v.to_str().ok());
    if text(header::CACHE_CONTROL).is_some_and(|c| c.contains("no-cache")) {
        return false;
    }
    if let Some(none_match) = text(header::IF_NONE_MATCH) {
        return none_match == "*" || none_match.split(',').map(str::trim).any(|m| m == etag || format!("W/{m}") == etag);
    }
    match (text(header::IF_MODIFIED_SINCE).and_then(|v| httpdate::parse_http_date(v).ok()), httpdate::parse_http_date(last_modified).ok()) {
        (Some(since), Some(modified)) => modified <= since,
        _ => false,
    }
}

/// The file with `send`'s caching headers, or a 304 when the request's validators say the caller's copy is current.
async fn file_response(path: &Path, request: &HeaderMap) -> Option<Response> {
    let modified = tokio::fs::metadata(path).await.ok()?.modified().ok()?;
    let bytes = tokio::fs::read(path).await.ok()?;
    let (etag, last_modified) = (etag(bytes.len() as u64, modified), httpdate::fmt_http_date(modified));
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=0"));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::ETAG, HeaderValue::from_str(&etag).ok()?);
    headers.insert(header::LAST_MODIFIED, HeaderValue::from_str(&last_modified).ok()?);
    if is_fresh(request, &etag, &last_modified) {
        return Some((StatusCode::NOT_MODIFIED, headers).into_response());
    }
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type(path)));
    Some((headers, bytes).into_response())
}

fn not_found() -> Response {
    ApiError::not_found("not found").into_response()
}

/// Everything no route matched: a built file, then (for a GET outside the daemon's own prefixes) the app shell, else a JSON 404.
pub async fn fallback(State(state): State<AppState>, method: Method, uri: Uri, headers: HeaderMap) -> Response {
    let path = uri.path();
    if !state.web.serve || is_reserved(path) || !(method == Method::GET || method == Method::HEAD) {
        return not_found();
    }
    if percent_decode(path).is_some_and(|p| p.contains('\0')) {
        return (StatusCode::BAD_REQUEST, Json(BAD_REQUEST_BODY.clone())).into_response();
    }
    if let Some(found) = find_file(&state.web.root, path).await {
        if let Some(response) = file_response(&found, &headers).await {
            return response;
        }
    }
    if method == Method::GET {
        if let Some(response) = file_response(&state.web.root.join("index.html"), &headers).await {
            return response;
        }
    }
    not_found()
}

/// The value of attribute `name` in an HTML start tag, with the reference's word-boundary-before and quoted-value rules.
fn attribute<'a>(tag: &'a str, lower_tag: &str, name: &str) -> Option<&'a str> {
    let mut from = 0;
    while let Some(at) = lower_tag[from..].find(name) {
        let start = from + at;
        from = start + name.len();
        if lower_tag[..start].chars().next_back().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let rest = tag[from..].trim_start();
        let Some(rest) = rest.strip_prefix('=') else { continue };
        let rest = rest.trim_start();
        if !rest.starts_with(['"', '\'']) {
            continue;
        }
        // as the reference's `["'](...)["']`: the value runs to the next quote of either kind, and must close
        let (value, closed) = rest[1..].split_once(['"', '\'']).map_or((&rest[1..], false), |(v, _)| (v, true));
        if closed {
            return Some(value);
        }
    }
    None
}

/// The entry script `index.html` names: the file name of the first module script's `src`.
fn module_script_name(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find("<script") {
        let start = from + at;
        let after = start + "<script".len();
        // `<script\b`: `<scripts>` is not a script tag
        if lower[after..].chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_') {
            from = after;
            continue;
        }
        let end = lower[start..].find('>').map_or(lower.len(), |e| start + e + 1);
        let (tag, lower_tag) = (&html[start..end], &lower[start..end]);
        from = end;
        if !attribute(tag, lower_tag, "type").is_some_and(|t| t.eq_ignore_ascii_case("module")) {
            continue;
        }
        if let Some(src) = attribute(tag, lower_tag, "src").filter(|s| !s.is_empty()) {
            return src.rsplit('/').next().filter(|n| !n.is_empty()).map(str::to_owned);
        }
    }
    None
}

/// The bundle a browser loading the dist right now would run, read from `index.html` on every call, or `None` when there is no readable shell.
pub async fn current_bundle(root: &Path) -> Option<String> {
    let html = tokio::fs::read_to_string(root.join("index.html")).await.ok()?;
    module_script_name(&html)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_daemons_own_prefixes_are_reserved_and_lookalikes_are_not() {
        for reserved in ["/api", "/api/x", "/ws/term/1", "/mcp/s", "/internal/shutdown", "/oauth/cb"] {
            assert!(is_reserved(reserved), "{reserved}");
        }
        for open in ["/", "/board", "/apix", "/internalx/a", "/assets/api/x"] {
            assert!(!is_reserved(open), "{open}");
        }
    }

    #[test]
    fn a_request_path_that_could_leave_the_dist_or_names_a_dotfile_names_no_file() {
        for bad in [
            "/../secret",
            "/a/../../secret",
            "/%2e%2e/secret",
            "/%2E%2E/secret",
            "/%2e%2e%2fsecret",
            "/..%2fsecret",
            "/a%5c..%5csecret",
            "/..\\secret",
            "/C:/Windows/win.ini",
            "/c%3a/x",
            "/assets/a.txt:stream",
            "/a%00b",
            "/.env",
            "/assets/.hidden",
            "/%2eenv",
            "/%ff",
        ] {
            assert_eq!(relative_segments(bad), None, "{bad}");
        }
        assert_eq!(
            relative_segments("/%252e%252e/x"),
            Some(vec!["%2e%2e".into(), "x".into()]),
            "double encoding decodes once, to a plain name"
        );
        assert_eq!(relative_segments("/assets//index-a.js"), Some(vec!["assets".into(), "index-a.js".into()]));
        assert_eq!(relative_segments("/"), Some(vec![]));
    }

    #[test]
    fn the_bundle_is_the_first_module_scripts_file_name() {
        let named = |html: &str| module_script_name(html);
        assert_eq!(named(r#"<script type="module" crossorigin src="/assets/index-AAA.js"></script><link rel="stylesheet" href="/assets/index-AAA.css">"#).as_deref(), Some("index-AAA.js"));
        assert_eq!(named(r#"<script src='/assets/x.js' TYPE = 'module'></script>"#).as_deref(), Some("x.js"));
        assert_eq!(named(r#"<script src="/a.js"></script><script type="module" src="/b.js">"#).as_deref(), Some("b.js"));
        assert_eq!(named(r#"<script type="module">inline()</script><script type="module" src="/c.js">"#).as_deref(), Some("c.js"));
        assert_eq!(named(r#"<script type="text/javascript" src="/a.js"></script>"#), None);
        assert_eq!(named(r#"<script type="module" src="/assets/"></script>"#), None);
        assert_eq!(named("<html></html>"), None);
    }

    use crate::fixture::{fixture, send, Fixture, LOOPBACK};
    use axum::Router;

    const SHELL: &[u8] = br#"<!doctype html><script type="module" src="/assets/index-abc.js"></script><div id="root"></div>"#;
    const ASSET: &[u8] = b"export const hello=1;";

    fn app_with_dist() -> (Fixture, Router) {
        let f = fixture(
            Some(&[("index.html", SHELL), ("assets/index-abc.js", ASSET), (".env", b"DOTSECRET"), ("assets/.hidden", b"DOTSECRET")]),
            false,
        );
        std::fs::write(f.dir.join("secret.txt"), "TOPSECRET").unwrap();
        let router = crate::app(f.state.clone()).unwrap();
        (f, router)
    }

    async fn get(router: &Router, path: &str) -> (u16, String) {
        let (status, body) = send(router, "GET", path, &[], "", Some(LOOPBACK)).await;
        (status.as_u16(), body)
    }

    #[tokio::test]
    async fn the_shell_an_asset_and_the_spa_fallback_are_served_and_the_daemons_prefixes_stay_json_404() {
        let (_f, router) = app_with_dist();
        let shell = String::from_utf8_lossy(SHELL).into_owned();
        assert_eq!(get(&router, "/").await, (200, shell.clone()));
        assert_eq!(get(&router, "/assets/index-abc.js").await, (200, String::from_utf8_lossy(ASSET).into_owned()));
        assert_eq!(get(&router, "/board").await, (200, shell.clone()));
        assert_eq!(get(&router, "/projects/abc/sessions").await, (200, shell.clone()));
        assert_eq!(get(&router, "/assets").await, (200, shell), "a directory with no index.html falls back to the shell");
        for reserved in ["/api/does-not-exist", "/api", "/internal/x", "/mcp", "/mcp/x/y", "/ws/x", "/oauth/cb"] {
            assert_eq!(get(&router, reserved).await, (404, r#"{"error":"not found"}"#.to_owned()), "{reserved}");
        }
        let (status, _) = send(&router, "HEAD", "/assets/index-abc.js", &[], "", Some(LOOPBACK)).await;
        assert_eq!(status.as_u16(), 200);
        let (status, body) = send(&router, "HEAD", "/board", &[], "", Some(LOOPBACK)).await;
        assert_eq!((status.as_u16(), body.as_str()), (404, ""), "a HEAD gets no shell fallback");
        assert_eq!(send(&router, "POST", "/board", &[], "{}", Some(LOOPBACK)).await.0.as_u16(), 404);
    }

    #[tokio::test]
    async fn files_and_the_shell_carry_caching_headers_and_a_current_copy_is_a_304() {
        let (_f, router) = app_with_dist();
        for path in ["/assets/index-abc.js", "/", "/board"] {
            let (status, headers, _) = crate::fixture::send_full(&router, "GET", path, &[], "", Some(LOOPBACK)).await;
            assert_eq!(status.as_u16(), 200, "{path}");
            let header = |n: &str| headers.get(n).and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
            assert_eq!(header("cache-control"), "public, max-age=0", "{path}");
            assert_eq!(header("accept-ranges"), "bytes", "{path}");
            assert!(header("etag").starts_with("W/\"") && header("last-modified").ends_with(" GMT"), "{path}: {headers:?}");
        }
        let (_, headers, _) = crate::fixture::send_full(&router, "GET", "/assets/index-abc.js", &[], "", Some(LOOPBACK)).await;
        let etag = headers.get("etag").unwrap().to_str().unwrap().to_owned();
        let modified = headers.get("last-modified").unwrap().to_str().unwrap().to_owned();
        let conditional = |name: &'static str, value: String| {
            let router = router.clone();
            async move {
                let (status, headers, body) =
                    crate::fixture::send_full(&router, "GET", "/assets/index-abc.js", &[(name, &value)], "", Some(LOOPBACK)).await;
                (status.as_u16(), headers.get("etag").is_some(), body)
            }
        };
        assert_eq!(conditional("if-none-match", etag.clone()).await, (304, true, String::new()));
        assert_eq!(
            conditional("if-none-match", etag.trim_start_matches("W/").to_owned()).await.0,
            304,
            "a strong spelling of the same tag"
        );
        assert_eq!(conditional("if-none-match", format!("\"nope\", {etag}")).await.0, 304, "a tag in a list");
        assert_eq!(conditional("if-none-match", "*".to_owned()).await.0, 304);
        assert_eq!(conditional("if-none-match", "W/\"other\"".to_owned()).await.0, 200);
        assert_eq!(conditional("if-modified-since", modified.clone()).await.0, 304);
        assert_eq!(conditional("if-modified-since", "Thu, 01 Jan 1970 00:00:00 GMT".to_owned()).await.0, 200);
        let (status, _, _) = crate::fixture::send_full(
            &router,
            "GET",
            "/assets/index-abc.js",
            &[("if-none-match", "W/\"other\""), ("if-modified-since", &modified)],
            "",
            Some(LOOPBACK),
        )
        .await;
        assert_eq!(status.as_u16(), 200, "If-Modified-Since is ignored when If-None-Match is present");
        let (status, _, _) = crate::fixture::send_full(
            &router,
            "GET",
            "/assets/index-abc.js",
            &[("if-none-match", &etag), ("cache-control", "no-cache")],
            "",
            Some(LOOPBACK),
        )
        .await;
        assert_eq!(status.as_u16(), 200, "no-cache is never fresh");
    }

    #[tokio::test]
    async fn a_trailing_slash_on_a_file_is_the_shell_and_a_nul_byte_is_a_400() {
        let (_f, router) = app_with_dist();
        let shell = String::from_utf8_lossy(SHELL).into_owned();
        assert_eq!(get(&router, "/assets/index-abc.js/").await, (200, shell));
        let (status, body) = get(&router, "/a%00b").await;
        assert_eq!(status, 400, "{body}");
        assert_eq!(body, r#"{"statusCode":400,"error":"Bad Request","message":"Bad Request"}"#);
        assert_eq!(get(&router, "/api/a%00b").await.0, 404, "a reserved prefix is decided before the file rules");
    }

    #[tokio::test]
    async fn content_types_follow_the_extension() {
        let f = fixture(Some(&[("index.html", SHELL), ("assets/a.js", ASSET), ("assets/a.css", b"a{}"), ("assets/a.bin", b"\x00")]), false);
        let router = crate::app(f.state.clone()).unwrap();
        for (path, wanted) in [
            ("/", "text/html"),
            ("/assets/a.js", "javascript"),
            ("/assets/a.css", "text/css"),
            ("/assets/a.bin", "application/octet-stream"),
        ] {
            let req = axum::http::Request::builder()
                .uri(path)
                .header("host", "127.0.0.1")
                .extension(axum::extract::ConnectInfo(LOOPBACK.parse::<std::net::SocketAddr>().unwrap()))
                .body(axum::body::Body::empty())
                .unwrap();
            let res = tower::ServiceExt::oneshot(router.clone(), req).await.unwrap();
            let got = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
            assert!(got.contains(wanted), "{path}: {got}");
        }
    }

    /// `@fastify/static` stats `<root>/<segments>`: Node's `statSync` of `sub./x.js` is ENOENT (judge/runs/f120b18f/node-measurement.txt). The candidate is
    /// built on the canonical root, a `\\?\` verbatim path, which Win32 does not strip, so the code is already literal; a parity pin, no guard.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_request_segment_ending_in_a_dot_or_space_names_no_file_as_the_verbatim_candidate_is_literal() {
        let s = crate::fixture::scratch("web-alias");
        let root = s.0.join("dist");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub").join("x.js"), "x").unwrap();
        std::fs::write(root.join("app.js"), "a").unwrap();
        assert!(
            find_file(&root, "/sub/x.js").await.is_some() && find_file(&root, "/app.js").await.is_some(),
            "the plain spellings are found"
        );
        let verbatim = std::fs::canonicalize(&root).unwrap();
        assert!(std::fs::metadata(root.join("sub.").join("x.js")).is_ok(), "premise: a plain path strips the dot");
        assert!(std::fs::metadata(verbatim.join("sub.").join("x.js")).is_err(), "premise: the verbatim path keeps an intermediate dot");
        assert!(std::fs::metadata(verbatim.join("app.js.")).is_err(), "premise: the verbatim path keeps a final dot");
        assert!(std::fs::metadata(verbatim.join("app.js ")).is_err(), "premise: the verbatim path keeps a final space");
        assert!(find_file(&root, "/sub./x.js").await.is_none(), "parity with Node: an intermediate dot");
        assert!(find_file(&root, "/app.js.").await.is_none(), "parity with Node: a final dot");
        assert!(find_file(&root, "/app.js%20").await.is_none(), "parity with Node: a final space");
        assert!(find_file(&root, "/sub%20/x.js").await.is_none(), "parity with Node: an intermediate space");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_request_segment_ending_in_a_dot_or_space_is_an_ordinary_name_off_windows() {
        let s = crate::fixture::scratch("web-ordinary");
        let root = s.0.join("dist");
        std::fs::create_dir_all(root.join("sub.")).unwrap();
        std::fs::write(root.join("sub.").join("x.js"), "x").unwrap();
        std::fs::write(root.join("app.js "), "a").unwrap();
        assert!(find_file(&root, "/sub./x.js").await.is_some(), "a dotted directory");
        assert!(find_file(&root, "/app.js%20").await.is_some(), "a file with a trailing space");
    }

    #[tokio::test]
    async fn with_no_dist_the_root_is_a_json_404_and_the_api_still_answers() {
        let f = fixture(None, false);
        let router = crate::app(f.state.clone()).unwrap();
        assert_eq!(get(&router, "/").await, (404, r#"{"error":"not found"}"#.to_owned()));
        assert_eq!(get(&router, "/api/version").await.0, 200);
    }

    #[tokio::test]
    async fn no_path_shape_reaches_a_file_outside_the_dist_or_a_dotfile() {
        let (f, router) = app_with_dist();
        let secrets = ["TOPSECRET", "DOTSECRET"];
        let key = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap();
        for path in [
            "/../secret.txt",
            "/../gateway-loopback.key",
            "/%2e%2e/secret.txt",
            "/%2E%2E/secret.txt",
            "/%2e%2e%2fsecret.txt",
            "/..%2fsecret.txt",
            "/..%5csecret.txt",
            "/%2e%2e%5csecret.txt",
            "/assets/../../secret.txt",
            "/%252e%252e/secret.txt",
            "/%2e%2e/%2e%2e/secret.txt",
            "/C:/Windows/win.ini",
            "/c%3a/secret.txt",
            "/secret.txt%00.js",
            "/%00",
            "/.env",
            "/%2eenv",
            "/assets/.hidden",
            "/assets/%2ehidden",
        ] {
            let (status, body) = get(&router, path).await;
            assert!(!secrets.iter().any(|s| body.contains(s)) && !body.contains(key.trim()), "{path} leaked: {body}");
            assert!(status == 200 || status == 400 || status == 404, "{path}: {status}");
        }
        assert_eq!(get(&router, "/assets/index-abc.js").await.0, 200, "the control: a real asset is served");
    }

    /// A directory link that needs no privilege: a symlink on Unix, a junction on Windows.
    fn link_dir(original: &Path, link: &Path) -> std::io::Result<()> {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(original, link);
        #[cfg(windows)]
        return match std::process::Command::new("cmd").arg("/C").arg("mklink").arg("/J").arg(link).arg(original).output()?.status.success()
        {
            true => Ok(()),
            false => Err(std::io::Error::other("mklink /J failed")),
        };
    }

    /// A file symlink, which Windows allows only to a privileged user.
    fn link_file(original: &Path, link: &Path) -> std::io::Result<()> {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(original, link);
        #[cfg(windows)]
        return std::os::windows::fs::symlink_file(original, link);
    }

    #[tokio::test]
    async fn a_link_that_leaves_the_dist_is_not_followed() {
        let (f, router) = app_with_dist();
        let dist = f.dir.join("web");
        std::fs::write(dist.join("inside.txt"), "INSIDE").unwrap();
        link_dir(&f.dir, &dist.join("escapedir")).unwrap();
        for path in ["/escapedir/secret.txt", "/escapedir/gateway-loopback.key", "/escapedir/web/index.html"] {
            let (_, body) = get(&router, path).await;
            assert!(!body.contains("TOPSECRET") && body.contains("div id=\"root\""), "{path} leaked or was not the shell: {body}");
        }
        match link_file(&f.dir.join("secret.txt"), &dist.join("escape.txt"))
            .and_then(|()| link_file(&dist.join("inside.txt"), &dist.join("alias.txt")))
        {
            Ok(()) => {
                let (_, body) = get(&router, "/escape.txt").await;
                assert!(!body.contains("TOPSECRET"), "a file symlink out of the dist leaked: {body}");
                assert_eq!(get(&router, "/alias.txt").await, (200, "INSIDE".to_owned()), "a symlink that stays inside the dist is served");
            }
            // creating a file symlink needs a privilege on Windows; without it the file half of this check did not run
            Err(e) if cfg!(windows) => eprintln!("SKIPPED the file-symlink half of a_link_that_leaves_the_dist_is_not_followed: {e}"),
            Err(e) => panic!("symlink creation failed: {e}"),
        }
    }

    #[tokio::test]
    async fn a_link_inside_the_dist_to_a_dotfile_or_a_dot_directory_is_not_served() {
        let (f, router) = app_with_dist();
        let dist = f.dir.join("web");
        std::fs::create_dir_all(dist.join(".private")).unwrap();
        std::fs::write(dist.join(".private").join("x.txt"), "DOTSECRET").unwrap();
        link_dir(&dist.join(".private"), &dist.join("public")).unwrap();
        let (_, body) = get(&router, "/public/x.txt").await;
        assert!(!body.contains("DOTSECRET"), "a directory link to a dot directory leaked: {body}");
        match link_file(&dist.join(".env"), &dist.join("config.txt")) {
            Ok(()) => assert!(!get(&router, "/config.txt").await.1.contains("DOTSECRET"), "a file link to a dotfile leaked"),
            Err(e) if cfg!(windows) => eprintln!("SKIPPED the file-symlink half of a_link_inside_the_dist_to_a_dotfile: {e}"),
            Err(e) => panic!("symlink creation failed: {e}"),
        }
    }

    /// The 8.3 short name of `path`, when the volume has one that differs from the long name.
    #[cfg(windows)]
    fn short_name(path: &Path) -> Option<String> {
        use std::os::windows::process::CommandExt;
        let out =
            std::process::Command::new("cmd").raw_arg(format!("/C for %I in (\"{}\") do @echo %~sI", path.display())).output().ok()?;
        let short = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
        let name = short.file_name()?.to_string_lossy().into_owned();
        (name.contains('~') && !name.starts_with('.')).then_some(name)
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_windows_short_name_does_not_reach_a_dotfile() {
        let (f, router) = app_with_dist();
        let dist = f.dir.join("web");
        let Some(short) = short_name(&dist.join(".env")) else {
            eprintln!("SKIPPED a_windows_short_name_does_not_reach_a_dotfile: this volume gives .env no 8.3 name");
            return;
        };
        eprintln!("8.3 name under test: {short}");
        for path in [format!("/{short}"), format!("/{}", short.to_lowercase())] {
            let (_, body) = get(&router, &path).await;
            assert!(!body.contains("DOTSECRET"), "{path} reached the dotfile: {body}");
        }
        if let Some(hidden) = short_name(&dist.join("assets").join(".hidden")) {
            assert!(!get(&router, &format!("/assets/{hidden}")).await.1.contains("DOTSECRET"));
        }
    }

    #[tokio::test]
    async fn the_bundle_is_read_live_and_a_missing_shell_is_null() {
        let f = fixture(Some(&[("index.html", br#"<script type="module" src="/assets/index-AAA.js"></script>"#)]), false);
        let root = f.state.web.root.clone();
        assert_eq!(current_bundle(&root).await.as_deref(), Some("index-AAA.js"));
        std::fs::write(root.join("index.html"), r#"<script type="module" src="/assets/index-BBB.js"></script>"#).unwrap();
        assert_eq!(current_bundle(&root).await.as_deref(), Some("index-BBB.js"), "nothing is cached");
        std::fs::remove_file(root.join("index.html")).unwrap();
        assert_eq!(current_bundle(&root).await, None);
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(current_bundle(&root).await, None);
    }
}
