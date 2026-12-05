use std::io;

#[derive(Debug, thiserror::Error)]
pub enum PtyError {
    #[error("pty setup failed: {0}")]
    Setup(String),
    #[error("spawn failed: {0}")]
    Spawn(String),
    #[error("containment failed: {0}")]
    Containment(String),
    #[error("the session's input is closed")]
    InputClosed,
    #[error(transparent)]
    Io(#[from] io::Error),
}
