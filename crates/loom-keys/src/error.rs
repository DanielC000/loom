use std::io;

/// What the key file was being used for when it failed: reading an existing key, or creating a new one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyFileOp {
    Read,
    Write,
}

/// No variant holds the key file's path, and `KeyFileIo` keeps only the error's kind and OS code (never an `io::Error`, whose text can
/// name the path): these errors reach shared logs, doctor output and REST bodies. @decision 6ad95cfe
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KeysError {
    #[error("the system random source failed: {0}")]
    Random(String),
    #[error("unrecognized secret envelope (expected \"v1:iv:tag:ciphertext\")")]
    EnvelopeFormat,
    #[error("malformed secret envelope (bad iv/tag length)")]
    EnvelopeLength,
    #[error("the secret envelope does not authenticate (tampered, or sealed under another key)")]
    EnvelopeAuth,
    #[error("secret key file is missing — stored credentials cannot be decrypted until the original secret.key is restored")]
    SecretKeyMissing,
    #[error(
        "secret key file is missing — Loom won't save new secrets until the original secret.key is restored (a new key would strand the secrets already stored)"
    )]
    EncryptRefused,
    #[error("the secret key probe could not be answered, so no key was created")]
    ProbeFailed,
    #[error("The secret key file is the wrong length (expected 32 bytes). It may be cut short or not Loom's key; put the original secret.key back.")]
    KeyFileLength { len: usize },
    #[error("The secret key file could not be {}: {kind}{}.", op.verb(), os_suffix(*os_code))]
    KeyFileIo { op: KeyFileOp, kind: io::ErrorKind, os_code: Option<i32> },
}

impl KeyFileOp {
    fn verb(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "written",
        }
    }
}

fn os_suffix(code: Option<i32>) -> String {
    code.map(|c| format!(" (os error {c})")).unwrap_or_default()
}

impl KeysError {
    pub(crate) fn key_file_io(op: KeyFileOp, error: &io::Error) -> Self {
        Self::KeyFileIo { op, kind: error.kind(), os_code: error.raw_os_error() }
    }

    /// The stable REST code of an error that refuses a save because of the key file; `None` for every other error.
    pub fn refusal_code(&self) -> Option<&'static str> {
        match self {
            Self::EncryptRefused | Self::SecretKeyMissing => Some("SECRET_KEY_MISSING"),
            Self::KeyFileLength { .. } | Self::KeyFileIo { op: KeyFileOp::Read, .. } => Some("SECRET_KEY_UNREADABLE"),
            Self::KeyFileIo { op: KeyFileOp::Write, .. } => Some("SECRET_KEY_UNWRITABLE"),
            _ => None,
        }
    }
}
