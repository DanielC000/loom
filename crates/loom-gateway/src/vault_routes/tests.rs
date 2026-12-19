use axum::http::HeaderMap;
use serde_json::{json, Value};

use super::*;
use crate::fixture::{link_dir, link_file, rig, scratch, Rig, Scratch, LOOPBACK};

const P: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

/// A project whose vault is `<scratch>/vault`, beside an `outside.txt` the reader must never serve.
async fn world(tag: &str) -> (Rig, Scratch) {
    let r = rig().await;
    let s = scratch(tag);
    let vault = s.0.join("vault");
    std::fs::create_dir_all(vault.join("sub")).unwrap();
    std::fs::write(vault.join("note.md"), "# hello\n").unwrap();
    std::fs::write(vault.join("sub/deep.txt"), "deep").unwrap();
    std::fs::write(s.0.join("outside.txt"), "outside secret").unwrap();
    r.add_project(P, "p", &vault.to_string_lossy()).await;
    (r, s)
}

fn url(route: &str, rel: &str) -> String {
    let encoded: String = rel
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect();
    format!("/api/projects/{P}/vault/{route}?path={encoded}")
}

async fn raw(r: &Rig, method: &str, rel: &str, extra: &[(&str, &str)]) -> (StatusCode, HeaderMap, String) {
    r.call_full(method, &url("raw", rel), extra, "").await
}

fn header<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name).map(|v| v.to_str().unwrap())
}

#[tokio::test]
async fn the_tree_lists_the_vault_flat_without_its_internals() {
    let (r, s) = world("vr-tree").await;
    std::fs::create_dir_all(s.0.join("vault/.git")).unwrap();
    std::fs::write(s.0.join("vault/.git/HEAD"), "x").unwrap();
    let (status, body) = r.call("GET", &format!("/api/projects/{P}/vault"), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!([{ "path": "note.md", "type": "file" }, { "path": "sub", "type": "dir" }, { "path": "sub/deep.txt", "type": "file" }])
    );
}

#[tokio::test]
async fn an_unknown_project_and_a_project_without_a_vault_are_told_apart_on_every_route() {
    let r = rig().await;
    r.add_project(P, "p", "").await;
    for (route, query) in [("", ""), ("/file", "?path=a"), ("/raw", "?path=a")] {
        let path = format!("/api/projects/{P}/vault{route}{query}");
        assert_eq!(r.call("GET", &path, "").await, (StatusCode::BAD_REQUEST, json!({ "error": "project has no vault" })), "{path}");
        let ghost = format!("/api/projects/ghost/vault{route}{query}");
        assert_eq!(r.call("GET", &ghost, "").await, (StatusCode::NOT_FOUND, json!({ "error": "project not found" })), "{ghost}");
    }
}

#[tokio::test]
async fn a_file_is_read_with_the_path_the_caller_gave() {
    let (r, _s) = world("vr-file").await;
    let (status, body) = r.call("GET", &url("file", "note.md"), "").await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "path": "note.md", "content": "# hello\n" })));
    let (_, body) = r.call("GET", &url("file", "sub/../sub/./deep.txt"), "").await;
    assert_eq!(body, json!({ "path": "sub/../sub/./deep.txt", "content": "deep" }), "the path is echoed as asked");
    for rel in ["missing.md", "sub", "", "."] {
        assert_eq!(r.call("GET", &url("file", rel), "").await, (StatusCode::NOT_FOUND, json!({ "error": "file not found" })), "{rel:?}");
    }
    let (status, body) = r.call("GET", &format!("/api/projects/{P}/vault/file"), "").await;
    assert_eq!((status, body), (StatusCode::NOT_FOUND, json!({ "error": "file not found" })), "no path at all");
}

#[tokio::test]
async fn a_path_that_leaves_the_vault_is_a_404_on_both_readers_and_never_leaks_the_outside_file() {
    let (r, s) = world("vr-escape").await;
    let absolute = s.0.join("outside.txt").to_string_lossy().into_owned();
    for rel in ["../outside.txt", "sub/../../outside.txt", "..%2foutside.txt", &absolute, "note.md\0"] {
        let (status, body) = r.call("GET", &url("file", rel), "").await;
        assert_eq!((status, &body), (StatusCode::NOT_FOUND, &json!({ "error": "file not found" })), "{rel:?}");
        let (status, _, text) = raw(&r, "GET", rel, &[]).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{rel:?}");
        assert!(!text.contains("outside secret"));
    }
}

#[cfg(windows)]
#[tokio::test]
async fn a_stream_suffix_or_a_reserved_device_name_is_a_404_on_both_readers() {
    let (r, _s) = world("vr-win-names").await;
    for rel in ["note.md:stream", "note.md::$DATA", "sub:x/deep.txt", "CON", "NUL", "con.txt", "COM1", "LPT1", "sub/NUL"] {
        let (status, body) = r.call("GET", &url("file", rel), "").await;
        assert_eq!((status, &body), (StatusCode::NOT_FOUND, &json!({ "error": "file not found" })), "{rel:?}");
        let (status, _, text) = raw(&r, "GET", rel, &[]).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{rel:?}");
        assert!(!text.contains("# hello"), "{rel:?}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_colon_in_a_name_is_served_where_it_is_an_ordinary_character_and_a_stream_suffix_is_a_404() {
    let (r, s) = world("vr-colon").await;
    std::fs::write(s.0.join("vault/a:b.md"), "colon").unwrap();
    let (status, body) = r.call("GET", &url("file", "a:b.md"), "").await;
    assert_eq!((status, &body), (StatusCode::OK, &json!({ "path": "a:b.md", "content": "colon" })));
    let (status, body) = r.call("GET", &url("file", "note.md:stream"), "").await;
    assert_eq!((status, &body), (StatusCode::NOT_FOUND, &json!({ "error": "file not found" })));
}

#[tokio::test]
async fn a_link_that_leaves_the_vault_is_a_404_and_one_that_stays_is_served() {
    let (r, s) = world("vr-link").await;
    let vault = s.0.join("vault");
    let outside = s.0.join("outside-dir");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "dir secret").unwrap();
    let mut ran = false;
    if link_dir(&outside, &vault.join("escape")) {
        ran = true;
        let (status, _, text) = raw(&r, "GET", "escape/secret.txt", &[]).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(!text.contains("secret"));
        assert_eq!(r.call("GET", &url("file", "escape/secret.txt"), "").await.0, StatusCode::NOT_FOUND);
    }
    if link_dir(&vault.join("sub"), &vault.join("inside")) {
        ran = true;
        assert_eq!(r.call("GET", &url("file", "inside/deep.txt"), "").await.1["content"], "deep");
    }
    if link_file(&s.0.join("outside.txt"), &vault.join("escape.txt")) {
        ran = true;
        assert_eq!(raw(&r, "GET", "escape.txt", &[]).await.0, StatusCode::NOT_FOUND);
    }
    if !ran {
        crate::fixture::skip("no link kind could be created here; no link case ran");
    }
}

#[tokio::test]
async fn raw_serves_the_bytes_with_the_headers_that_keep_a_file_from_running_as_this_origin() {
    let (r, s) = world("vr-raw").await;
    let vault = s.0.join("vault");
    let bytes: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    for name in ["img.png", "doc.pdf", "pic.svg", "page.html", "blob.bin", "note.txt"] {
        std::fs::write(vault.join(name), &bytes).unwrap();
    }
    let sandbox = Some("sandbox; default-src 'none'");
    for (name, ctype, csp) in [
        ("img.png", "image/png", sandbox),
        ("pic.svg", "image/svg+xml", sandbox),
        ("page.html", "application/octet-stream", sandbox),
        ("blob.bin", "application/octet-stream", sandbox),
        ("note.txt", "text/plain; charset=utf-8", sandbox),
        ("doc.pdf", "application/pdf", None),
    ] {
        let (status, h, _) = raw(&r, "GET", name, &[]).await;
        assert_eq!(status, StatusCode::OK, "{name}");
        assert_eq!(header(&h, "content-type"), Some(ctype), "{name}");
        assert_eq!(header(&h, "content-length"), Some("200000"), "{name}");
        assert_eq!(header(&h, "x-content-type-options"), Some("nosniff"), "{name}");
        assert_eq!(header(&h, "content-security-policy"), csp, "{name}");
        let attachment = name == "pic.svg";
        assert_eq!(header(&h, "content-disposition"), attachment.then_some("attachment"), "{name}");
        assert_eq!(header(&h, "vary"), (name == "doc.pdf").then_some("Sec-Fetch-Dest"), "{name}");
    }
    let (_, h, _) = raw(&r, "GET", "doc.pdf", &[("sec-fetch-dest", "document")]).await;
    assert_eq!(header(&h, "content-disposition"), Some("attachment"), "a pdf opened as a document is a download");
    let (_, h, _) = raw(&r, "GET", "doc.pdf", &[("sec-fetch-dest", "object")]).await;
    assert_eq!(header(&h, "content-disposition"), None);
    let (_, _, body) = raw(&r, "GET", "blob.bin", &[]).await;
    assert_eq!(body.len(), 200_000 + body.matches('\u{FFFD}').count() * 2, "the body is the file (lossy text view of binary)");
}

#[tokio::test]
async fn a_repeated_path_is_refused_on_both_readers_after_the_project_checks() {
    let (r, _s) = world("vr-twice").await;
    for route in ["file", "raw"] {
        let both = format!("/api/projects/{P}/vault/{route}?path=note.md&path=sub%2Fdeep.txt");
        assert_eq!(r.call("GET", &both, "").await, (StatusCode::BAD_REQUEST, json!({ "error": "path must be given once" })), "{route}");
        let ghost = format!("/api/projects/ghost/vault/{route}?path=a&path=b");
        assert_eq!(r.call("GET", &ghost, "").await.0, StatusCode::NOT_FOUND, "{route}: the project is checked first");
    }
    let plus = format!("/api/projects/{P}/vault/file?other=1&path=sub%2Fdeep.txt");
    assert_eq!(r.call("GET", &plus, "").await.1["content"], "deep", "other keys do not matter");
}

#[tokio::test]
async fn raw_bytes_arrive_whole() {
    let (r, s) = world("vr-bytes").await;
    let bytes: Vec<u8> = (0..300_000u32).map(|i| 32 + (i % 90) as u8).collect();
    std::fs::write(s.0.join("vault/big.txt"), &bytes).unwrap();
    let response =
        crate::fixture::send_with(&r.router, "GET", &url("raw", "big.txt"), &[("authorization", &r.bearer)], "", Some(LOOPBACK), |_| {})
            .await;
    assert_eq!(response.2.len(), 300_000, "every byte of an ascii-range file arrives, in more than one frame");
}

#[tokio::test]
async fn head_answers_the_same_headers_as_get_without_a_body() {
    let (r, _s) = world("vr-head").await;
    let (_, get, _) = raw(&r, "GET", "note.md", &[]).await;
    let (status, head, body) = raw(&r, "HEAD", "note.md", &[]).await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, ""));
    for name in ["content-type", "content-length", "x-content-type-options", "content-security-policy"] {
        assert_eq!(header(&head, name), header(&get, name), "{name}");
    }
    assert_eq!(header(&head, "content-length"), Some("8"));
    let (status, _, _) = raw(&r, "HEAD", "missing.md", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = raw(&r, "HEAD", "../outside.txt", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// HEAD never opens the file: a file the process cannot read still answers its headers, while GET cannot open it.
#[cfg(unix)]
#[tokio::test]
async fn head_does_not_open_the_file() {
    use std::os::unix::fs::PermissionsExt;
    let (r, s) = world("vr-head-open").await;
    let file = s.0.join("vault/locked.txt");
    std::fs::write(&file, "locked").unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::File::open(&file).is_ok() {
        crate::fixture::skip("this account can read a mode-000 file (root); the no-open case did not run");
        return;
    }
    let (status, h, _) = raw(&r, "HEAD", "locked.txt", &[]).await;
    assert_eq!((status, header(&h, "content-length")), (StatusCode::OK, Some("6")));
    assert_eq!(raw(&r, "GET", "locked.txt", &[]).await.0, StatusCode::NOT_FOUND, "GET does open it");
}

#[tokio::test]
async fn raw_needs_a_path_refuses_a_directory_and_refuses_a_file_over_the_cap() {
    let (r, s) = world("vr-limits").await;
    let (status, body) = r.call("GET", &format!("/api/projects/{P}/vault/raw"), "").await;
    assert_eq!((status, body), (StatusCode::BAD_REQUEST, json!({ "error": "path required" })));
    assert_eq!(raw(&r, "GET", "sub", &[]).await.0, StatusCode::NOT_FOUND);
    let big = std::fs::File::create(s.0.join("vault/huge.bin")).unwrap();
    big.set_len(RAW_MAX_BYTES + 1).unwrap();
    for method in ["GET", "HEAD"] {
        let (status, _, text) = raw(&r, method, "huge.bin", &[]).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{method}");
        if method == "GET" {
            assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({ "error": "file too large" }));
        }
    }
    let edge = std::fs::File::create(s.0.join("vault/edge.bin")).unwrap();
    edge.set_len(RAW_MAX_BYTES).unwrap();
    assert_eq!(raw(&r, "HEAD", "edge.bin", &[]).await.0, StatusCode::OK, "exactly the cap is served");
}

#[tokio::test]
async fn the_reader_is_public_and_the_write_verbs_are_not_registered_here() {
    let (r, _s) = world("vr-tier").await;
    for route in ["", "/file?path=note.md", "/raw?path=note.md"] {
        let path = format!("/api/projects/{P}/vault{route}");
        let (status, _, _) = crate::fixture::send_full(&r.router, "GET", &path, &[], "", Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::OK, "{path}: a Public route answers a loopback peer with no credential");
    }
    for method in ["PUT", "POST", "DELETE"] {
        let (status, h, text) =
            r.call_full(method, &format!("/api/projects/{P}/vault/file"), &[], r#"{"path":"x.md","content":"y"}"#).await;
        assert_eq!((status, text.as_str(), header(&h, "allow")), (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#, None), "{method}");
    }
}
