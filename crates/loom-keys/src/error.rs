use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum KeysError {
    #[error("the system random source failed: {0}")]
    Random(String),
    #[error("unrecognized secret envelope (expected \"v1:iv:tag:ciphertext\")")]
    EnvelopeFormat,
    #[error("malformed secret envelope (bad iv/tag length)")]
    EnvelopeLength,
    #[error("the secret envelope does not authenticate (tampered, or sealed under another key)")]
    EnvelopeAuth,
    #[error("envelope key at {path} has unexpected length {len} (expected 32)")]
    KeyFileLength { path: PathBuf, len: usize },
    #[error("envelope key file {path}: {source}")]
    KeyFileIo { path: PathBuf, source: std::io::Error },
}
