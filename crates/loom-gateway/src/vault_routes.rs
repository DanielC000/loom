//! The read-only vault reader: `GET /api/projects/{id}/vault`, `GET .../vault/file`, `GET` and `HEAD .../vault/raw`. TS:
//! `gateway/server.ts` 5372 to 5439 and `vault/browser.ts`. These are `Tier::Public` reads (a remote token may read them).
//!
//! The write verbs on these paths (PUT, POST, DELETE on `vault/file`) belong to the vault writer step and are not registered
//! here. Every path a caller names goes through `vault_guard`; the raw route is a trust boundary of its own:
//! decision 68bef69c (never serve these bytes without the sandbox CSP, `nosniff` and the attachment rule, never drop the PDF
//! carve-out) and decision 3c783791 (HEAD answers the headers and never opens the file).

use std::path::PathBuf;
use std::pin::Pin;
use std::task::{Context, Poll};

use axum::body::{Body, Bytes};
use axum::extract::{Path, RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use http_body::{Frame, SizeHint};
use loom_contract::error::ErrorKind;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, ReadBuf};

use crate::error::ApiError;
use crate::vault_guard;
use crate::AppState;

/// 50 MiB: a larger file is refused with 413 rather than streamed.
const RAW_MAX_BYTES: u64 = 50 * 1024 * 1024;
const CHUNK: usize = 64 * 1024;

type Reply = Result<Response, ApiError>;

/// The project's vault directory, or the reply for a project that is unknown or has none.
async fn vault_of(state: &AppState, id: String) -> Result<PathBuf, ApiError> {
    let project =
        state.store.project_get(id).await.map_err(|e| ApiError::from_error(&e))?.ok_or_else(|| ApiError::not_found("project not found"))?;
    if project.vault_path.is_empty() {
        return Err(ApiError::new(ErrorKind::Invalid, "project has no vault"));
    }
    Ok(PathBuf::from(project.vault_path))
}

async fn blocking<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(job).await.map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string()))
}

/// The `path` query value (empty when absent). A repeated `path` is refused: the reference throws on it and answers a 500.
fn requested(query: Option<String>) -> Result<String, ApiError> {
    let query = query.unwrap_or_default();
    let mut paths = url::form_urlencoded::parse(query.as_bytes()).filter(|(key, _)| key == "path").map(|(_, value)| value.into_owned());
    let first = paths.next().unwrap_or_default();
    match paths.next() {
        Some(_) => Err(ApiError::new(ErrorKind::Invalid, "path must be given once")),
        None => Ok(first),
    }
}

pub async fn tree(State(state): State<AppState>, Path(id): Path<String>) -> Reply {
    let vault = vault_of(&state, id).await?;
    Ok(Json(Value::Array(blocking(move || vault_guard::tree(&vault)).await?)).into_response())
}

pub async fn file(State(state): State<AppState>, Path(id): Path<String>, RawQuery(query): RawQuery) -> Reply {
    let vault = vault_of(&state, id).await?;
    let rel = requested(query)?;
    let wanted = rel.clone();
    let content = blocking(move || vault_guard::read_text(&vault, &wanted)).await?;
    let content = content.ok_or_else(|| ApiError::not_found("file not found"))?;
    Ok(Json(json!({ "path": rel, "content": content })).into_response())
}

/// The file's bytes in 64 KiB frames, with the exact size announced up front.
struct FileBody {
    file: tokio::fs::File,
    left: u64,
    chunk: Vec<u8>,
}

impl http_body::Body for FileBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let this = &mut *self;
        let mut buf = ReadBuf::new(&mut this.chunk);
        match Pin::new(&mut this.file).poll_read(cx, &mut buf) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(e)) => Poll::Ready(Some(Err(e))),
            Poll::Ready(Ok(())) if buf.filled().is_empty() => Poll::Ready(None),
            Poll::Ready(Ok(())) => {
                let data = Bytes::copy_from_slice(buf.filled());
                this.left = this.left.saturating_sub(data.len() as u64);
                Poll::Ready(Some(Ok(Frame::data(data))))
            }
        }
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.left)
    }
}

/// The raw bytes of a vault file with the headers that keep an untrusted file from running as a document of this origin.
pub async fn raw(
    State(state): State<AppState>,
    Path(id): Path<String>,
    method: Method,
    request: HeaderMap,
    RawQuery(query): RawQuery,
) -> Reply {
    let vault = vault_of(&state, id).await?;
    let rel = requested(query)?;
    if rel.is_empty() {
        return Err(ApiError::new(ErrorKind::Invalid, "path required"));
    }
    let wanted = rel.clone();
    let stat = blocking(move || vault_guard::stat(&vault, &wanted)).await?.ok_or_else(|| ApiError::not_found("file not found"))?;
    if stat.size > RAW_MAX_BYTES {
        return Ok((StatusCode::PAYLOAD_TOO_LARGE, Json(json!({ "error": "file too large" }))).into_response());
    }
    let content_type = vault_guard::content_type(&rel);
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(stat.size));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if content_type == "application/pdf" {
        headers.insert(header::VARY, HeaderValue::from_static("Sec-Fetch-Dest"));
        if request.get("sec-fetch-dest").is_some_and(|v| v == "document") {
            headers.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
        }
    } else {
        headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox; default-src 'none'"));
    }
    if vault_guard::is_active_document(content_type) {
        headers.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
    }
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        let opened = tokio::fs::File::open(&stat.real).await.map_err(|_| ApiError::not_found("file not found"))?;
        Body::new(FileBody { file: opened, left: stat.size, chunk: vec![0u8; CHUNK] })
    };
    Ok((StatusCode::OK, headers, body).into_response())
}

#[cfg(test)]
mod tests;
