//! The two filesystem facts a resume checks before it spawns: the engine's transcript file and the session's own working directory. Blocking reads,
//! so a caller runs them on the blocking pool; a trait so a test names the answers.

#![allow(clippy::disallowed_methods, reason = "these reads run on the blocking pool, never on the async runtime")]

use std::path::{Component, Path, PathBuf};

pub trait Probes: Send + Sync + 'static {
    /// Whether the engine still has a transcript for `engine_session_id` (`engineTranscriptExists`: any project directory holding `<id>.jsonl`).
    fn transcript_exists(&self, engine_session_id: &str) -> bool;

    /// Whether the session's working directory exists (`sessionCwdMissing`, negated): the transcript outlives a removed worktree, and a resume into
    /// a missing directory dies at once.
    fn cwd_exists(&self, cwd: &str) -> bool;
}

pub struct FsProbes {
    projects_root: PathBuf,
}

impl FsProbes {
    pub fn new(projects_root: PathBuf) -> Self {
        Self { projects_root }
    }
}

/// One normal path component: an engine id comes from the engine, and is never allowed to name another directory.
fn is_one_component(id: &str) -> bool {
    let mut parts = Path::new(id).components();
    matches!((parts.next(), parts.next()), (Some(Component::Normal(_)), None))
}

impl Probes for FsProbes {
    fn transcript_exists(&self, engine_session_id: &str) -> bool {
        if !is_one_component(engine_session_id) {
            return false;
        }
        let file = format!("{engine_session_id}.jsonl");
        let Ok(projects) = std::fs::read_dir(&self.projects_root) else { return false };
        projects.flatten().any(|project| project.path().join(&file).is_file())
    }

    fn cwd_exists(&self, cwd: &str) -> bool {
        Path::new(cwd).exists()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("loom-probes-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_transcript_is_found_in_any_project_directory() {
        let dir = root("found");
        std::fs::create_dir_all(dir.join("-a-b")).unwrap();
        std::fs::write(dir.join("-a-b").join("eng-1.jsonl"), "{}").unwrap();
        let probes = FsProbes::new(dir.clone());
        assert!(probes.transcript_exists("eng-1"));
        assert!(!probes.transcript_exists("eng-2"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_engine_id_that_names_another_path_never_matches() {
        let dir = root("escape");
        std::fs::create_dir_all(dir.join("p")).unwrap();
        std::fs::write(dir.join("outside.jsonl"), "{}").unwrap();
        let probes = FsProbes::new(dir.join("p"));
        for id in ["../outside", "a/b", "", ".."] {
            assert!(!probes.transcript_exists(id), "{id:?}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_missing_projects_root_has_no_transcripts() {
        assert!(!FsProbes::new(PathBuf::from("/no/such/root")).transcript_exists("eng-1"));
    }
}
