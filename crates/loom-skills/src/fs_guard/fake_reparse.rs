//! The test seam that stands in for a non-surrogate reparse point: no Linux file is one, so a test marks a path and the guard reads it as one.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

static MARKED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// The path stays marked until this is dropped.
pub struct Marked(PathBuf);

pub fn mark(path: &Path) -> Marked {
    MARKED.lock().unwrap_or_else(PoisonError::into_inner).push(path.to_path_buf());
    Marked(path.to_path_buf())
}

pub fn is_marked(path: &Path) -> bool {
    MARKED.lock().unwrap_or_else(PoisonError::into_inner).iter().any(|m| m == path)
}

impl Drop for Marked {
    fn drop(&mut self) {
        let mut marked = MARKED.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(at) = marked.iter().position(|m| *m == self.0) {
            marked.remove(at);
        }
    }
}
