//! Fixtures for the injection tests: a store, a working directory, the fakes for the seams, and a fluent way to call `inject_skills`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::*;
use crate::testing::{fixture, skill_text, write, Tmp};
use crate::{Provenance, SkillStore};

pub struct FakeClock(pub AtomicU64);

impl FakeClock {
    pub fn advance(&self, ms: u64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clock for FakeClock {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// Answers per pathspec (default: untracked, an empty listing) and records every call.
#[derive(Default)]
pub struct FakeTracked {
    pub answers: Mutex<HashMap<String, Option<Vec<String>>>>,
    pub calls: Mutex<Vec<(PathBuf, String)>>,
}

impl FakeTracked {
    pub fn answer(&self, pathspec: &str, files: Option<Vec<String>>) {
        self.answers.lock().unwrap().insert(pathspec.to_owned(), files);
    }

    pub fn call_count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

impl TrackedCheck for FakeTracked {
    fn tracked_files(&self, repo_root: &Path, pathspec: &str) -> Option<Vec<String>> {
        self.calls.lock().unwrap().push((repo_root.to_path_buf(), pathspec.to_owned()));
        self.answers.lock().unwrap().get(pathspec).cloned().unwrap_or(Some(Vec::new()))
    }
}

pub struct Fx {
    pub tmp: Tmp,
    pub store: SkillStore,
    pub cwd: PathBuf,
    pub worktrees: PathBuf,
    pub injector: Injector,
    pub tracked: Arc<FakeTracked>,
    pub clock: Arc<FakeClock>,
}

pub const T0: u64 = 1_700_000_000_000;

/// A store, an empty cwd and a worktrees directory beside it. `.git` is created in the cwd on request, so the shared-cwd reclaim has a repo.
pub fn fx() -> Fx {
    build(false)
}

/// The same, with the production default for the git-tracked check: it answers "unknown" to everything.
pub fn fx_fail_closed() -> Fx {
    build(true)
}

fn build(fail_closed: bool) -> Fx {
    let (tmp, store) = fixture();
    let (cwd, worktrees) = (tmp.path().join("cwd"), tmp.path().join("wt"));
    fs::create_dir_all(&cwd).unwrap();
    fs::create_dir_all(&worktrees).unwrap();
    write(&tmp.path().join("fragment.md"), "FRAGMENT\n");
    let (tracked, clock) = (Arc::new(FakeTracked::default()), Arc::new(FakeClock(AtomicU64::new(T0))));
    let mut env = InjectEnv::new(
        store.clone(),
        worktrees.clone(),
        tmp.path().join("fragment.md"),
        crate::fs_guard::HomeRoot::new(tmp.path().join("scratch")),
    );
    if !fail_closed {
        env.tracked = tracked.clone();
    }
    env.clock = clock.clone();
    Fx { tmp, store, cwd, worktrees, injector: Injector::new(env), tracked, clock }
}

impl Fx {
    /// A store skill with a `SKILL.md` and any extra files.
    pub fn skill(&self, name: &str, body: &str) -> &Self {
        write(&self.store.skills_dir().join(name).join("SKILL.md"), &skill_text(name, body));
        self
    }

    pub fn file(&self, name: &str, rel: &str, text: &str) -> &Self {
        write(&self.store.skills_dir().join(name).join(rel), text);
        self
    }

    pub fn stamp(&self, name: &str, p: Provenance) -> &Self {
        assert!(match p {
            Provenance::Human => self.store.stamp_skill_provenance_human(name),
            Provenance::Agent => self.store.stamp_skill_provenance_agent(name),
        });
        self
    }

    /// Ship `name` as a bundled asset with the same text as the store copy.
    pub fn bundled(&self, name: &str, body: &str) -> &Self {
        self.skill(name, body);
        write(&self.store.assets_dir().join(name).join("SKILL.md"), &skill_text(name, body));
        self
    }

    pub fn dir(&self) -> PathBuf {
        self.cwd.join(".claude").join("skills")
    }

    pub fn placed(&self, name: &str) -> PathBuf {
        self.dir().join(name)
    }

    pub fn exclude_file(&self) -> PathBuf {
        self.cwd.join(".git").join("info").join("exclude")
    }

    pub fn git_dir(&self) -> &Self {
        fs::create_dir_all(self.cwd.join(".git")).unwrap();
        self
    }

    pub fn call(&self, sid: &str) -> Call<'_> {
        Call {
            fx: self,
            cwd: self.cwd.clone(),
            sid: sid.to_owned(),
            subset: None,
            role: None,
            obsidian: false,
            granted: Vec::new(),
            live: None,
        }
    }

    pub fn manifest(&self) -> serde_json::Value {
        serde_json::from_str(&fs::read_to_string(self.dir().join(".loom-skills.json")).unwrap()).unwrap()
    }

    pub fn sidecar(&self) -> serde_json::Value {
        serde_json::from_str(&fs::read_to_string(self.dir().join(".loom-skills-fingerprints.json")).unwrap()).unwrap()
    }

    /// Rewrites the sidecar in place: `edit` gets the current one (an empty object when there is none yet).
    pub fn edit_sidecar(&self, edit: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>)) {
        let path = self.dir().join(".loom-skills-fingerprints.json");
        let mut side: serde_json::Map<String, serde_json::Value> =
            fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        edit(&mut side);
        write(&path, &serde_json::Value::Object(side).to_string());
    }

    pub fn fingerprint(&self, name: &str) -> String {
        fingerprint_skill_dir(&crate::fs_guard::UserRoot(self.placed(name))).unwrap()
    }
}

type LiveFn = Box<dyn Fn(&str) -> bool>;

pub struct Call<'a> {
    fx: &'a Fx,
    pub cwd: PathBuf,
    sid: String,
    subset: Option<Vec<String>>,
    role: Option<String>,
    obsidian: bool,
    granted: Vec<String>,
    live: Option<LiveFn>,
}

impl Call<'_> {
    pub fn cwd(mut self, p: &Path) -> Self {
        self.cwd = p.to_path_buf();
        self
    }

    pub fn subset(mut self, names: &[&str]) -> Self {
        self.subset = Some(names.iter().map(|s| (*s).to_owned()).collect());
        self
    }

    pub fn role(mut self, r: &str) -> Self {
        self.role = Some(r.to_owned());
        self
    }

    pub fn obsidian(mut self) -> Self {
        self.obsidian = true;
        self
    }

    pub fn granted(mut self, slugs: &[&str]) -> Self {
        self.granted = slugs.iter().map(|s| (*s).to_owned()).collect();
        self
    }

    pub fn live(mut self, f: impl Fn(&str) -> bool + 'static) -> Self {
        self.live = Some(Box::new(f));
        self
    }

    pub fn run(self) -> Result<InjectOutcome, InjectError> {
        self.fx.injector.inject_skills(&InjectArgs {
            cwd: &self.cwd,
            session_id: &self.sid,
            subset: self.subset.as_deref(),
            role: self.role.as_deref(),
            obsidian_enabled: self.obsidian,
            is_session_live: self.live.as_deref(),
            granted_capabilities: &self.granted,
            capability_bindings: CAPABILITY_BOUND_SKILLS,
        })
    }

    pub fn ok(self) -> InjectOutcome {
        self.run().unwrap()
    }
}

/// Run `f` on another thread while `store`'s lock is held on this one; returns whether `f` finished while the lock was still held, then
/// releases the lock and joins. It waits on an event, never a clock: either `f` is observed parked on the lock (it cannot finish while
/// the lock is held) or it finishes without ever parking, which is the answer `true`.
pub fn finishes_while_store_locked<T: Send + 'static>(store: &SkillStore, f: impl FnOnce() -> T + Send + 'static) -> bool {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    let (held_tx, held_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let lock = store.lock();
    let holder = std::thread::spawn(move || {
        lock.run(|| {
            held_tx.send(()).unwrap();
            let _ = release_rx.recv();
        });
    });
    held_rx.recv().unwrap();
    let done = Arc::new(AtomicBool::new(false));
    let flag = done.clone();
    let worker = std::thread::spawn(move || {
        let r = f();
        flag.store(true, Ordering::SeqCst);
        r
    });
    let probe = store.lock();
    while probe.waiting() == 0 && !done.load(Ordering::SeqCst) {
        std::thread::yield_now();
    }
    let finished_early = done.load(Ordering::SeqCst);
    release_tx.send(()).unwrap();
    holder.join().unwrap();
    worker.join().unwrap();
    finished_early
}
