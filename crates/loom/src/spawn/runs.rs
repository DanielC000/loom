//! What each running session owns until it exits: its two secret files and its hook token. TS: `markReady` (host.ts:15823-15827), the `SessionStart`
//! case (host.ts:10169-10173) and `onExit` (host.ts:7529-7533). Runs are told apart by the registration token (`SessionHandle::token`), never by the
//! session id: a resumed run 2 writes the same file names and the same id as run 1.
//! @decision f11011ce — a start registers its files and token (`offer`) inside the prepare closure, once the id is reserved; the EXIT of the run
//! that holds the id is the only remover of a run that was never owned, and `own` only binds. See `docs/decisions/f11011ce-start-context-and-run-files.md`.
//! @decision 58cf9cb0 — exit removes both files whatever ready or `SessionStart` already did; the settings file goes early only after
//! `SessionStart` (a50b8afd). See `docs/decisions/58cf9cb0-spawn-prepare-pure-pieces.md`.

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

use loom_contract::secret::Secret;
use loom_gateway::tokens_match;
use loom_session::remove_file_quietly;

use crate::spawn::session_files::SessionFilePaths;

/// Run tokens grow, so when the tombstones pass this many the smallest (the oldest run) goes: a run that ended that long ago has long been owned.
const MAX_ENDED: usize = 1024;

/// What a start registered for its session id. `run` is `None` until the started run binds it (`own`), and the files stay here until then.
struct Offer {
    token: Secret,
    mcp_token: Secret,
    run: Option<u64>,
    files: Option<SessionFilePaths>,
}

#[derive(Default)]
struct Run {
    files: Option<SessionFilePaths>,
    session_start: bool,
    ready: bool,
}

impl Run {
    /// What ready and `SessionStart` so far allow removing. Never takes a path out of the run, so a removal that failed is tried again by the next
    /// event and, at the end, by the exit (a token must not outlive its session).
    fn removable(&self) -> Vec<PathBuf> {
        let Some(files) = &self.files else { return Vec::new() };
        match (self.ready, self.session_start) {
            (true, true) => vec![files.mcp_config.clone(), files.settings.clone()],
            (true, false) => vec![files.mcp_config.clone()],
            (false, _) => Vec::new(),
        }
    }
}

#[derive(Default)]
struct Book {
    runs: HashMap<u64, Run>,
    ended: BTreeSet<u64>,
    offers: HashMap<String, Offer>,
}

/// Every method that removes files is blocking; a caller on an async task runs it on the blocking pool. Removal is best-effort and idempotent.
#[derive(Default)]
pub struct SessionRuns {
    book: Mutex<Book>,
}

impl SessionRuns {
    fn book(&self) -> std::sync::MutexGuard<'_, Book> {
        self.book.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Registers the files a start wrote and the token it put in them. Called from inside the prepare closure once the files exist and the id is
    /// reserved: an earlier call would overwrite the offer of a run that is still live and whose start is about to be refused. From here on the
    /// exit of the run that holds the id removes them, whether or not `own` ever comes.
    pub fn offer(&self, session_id: &str, token: &Secret, mcp_token: &Secret, files: SessionFilePaths) {
        let offer = Offer { token: token.clone(), mcp_token: mcp_token.clone(), run: None, files: Some(files) };
        self.book().offers.insert(session_id.to_owned(), offer);
    }

    /// The verdict of the session's own MCP token (TS `verifyMcpToken`, host.ts:10038-10047) and whether there is a run to ask, in one lock: `None`
    /// when no run has offered for the id (only then may another table answer), else whether `presented` matches. The run's end drops the offer
    /// before its exit row is written, so the token is refused from the moment the exit is recorded.
    pub fn check_mcp_token(&self, session_id: &str, presented: &str) -> Option<bool> {
        let book = self.book();
        book.offers.get(session_id).map(|offer| tokens_match(presented, offer.mcp_token.as_str()))
    }

    /// A start that failed after its offer takes back that offer and nothing else (its files are removed by the failed start itself): a later
    /// start of the id may already have offered another.
    pub fn withdraw(&self, session_id: &str, token: &Secret) {
        let mut book = self.book();
        if book.offers.get(session_id).is_some_and(|offer| offer.run.is_none() && offer.token == *token) {
            book.offers.remove(session_id);
        }
    }

    pub fn verify_hook_token(&self, session_id: &str, presented: &str) -> bool {
        self.book().offers.get(session_id).is_some_and(|offer| tokens_match(presented, offer.token.as_str()))
    }

    /// A session whose start succeeded binds its offer to its run. Whatever ready or `SessionStart` reported between the launch and now is applied
    /// here. A run that already ended is only dropped: its exit removed the offer's files and token while the id was still held, and the paths may
    /// by now belong to the next run of the id.
    pub fn own(&self, run: u64, session_id: &str, hook_token: &Secret) {
        let removals = {
            let mut book = self.book();
            if book.ended.contains(&run) {
                return;
            }
            let files = match book.offers.get_mut(session_id).filter(|offer| offer.token == *hook_token && offer.run.is_none()) {
                Some(offer) => {
                    offer.run = Some(run);
                    offer.files.take()
                }
                None => None,
            };
            let state = book.runs.entry(run).or_default();
            state.files = files;
            state.removable()
        };
        remove_all(&removals);
    }

    /// The session is ready: the CLI has read its mcp-config at startup, so that file always goes (decision ed0757d6). The settings file goes only
    /// when `SessionStart` was observed: ready can also come from the fallback timer before the CLI has parsed `--settings` (a50b8afd).
    pub fn on_ready(&self, run: u64) {
        self.observe(run, |state| state.ready = true);
    }

    /// `SessionStart` fired. When the session was already ready, the ready step skipped the settings file and never runs again, so it goes here
    /// (the late-`SessionStart` linger, a50b8afd). Before ready this removes nothing: `on_ready` decides.
    pub fn on_session_start(&self, run: u64) {
        self.observe(run, |state| state.session_start = true);
    }

    fn observe(&self, run: u64, set: impl FnOnce(&mut Run)) {
        let removals = {
            let mut book = self.book();
            if book.ended.contains(&run) {
                return;
            }
            let state = book.runs.entry(run).or_default();
            set(state);
            state.removable()
        };
        remove_all(&removals);
    }

    /// The run that held `session_id` ended, however it ended: both files are removed again whatever ready or `SessionStart` already did, its
    /// token is no longer verifiable, and the run is remembered as ended so that no later event or `own` of it brings it back. Called while the
    /// registry still holds the id, so an offer that no run has bound yet can only be this run's own.
    pub fn on_exit(&self, run: u64, session_id: &str) {
        self.end(Some(run), session_id);
    }

    /// The same end for a daemon that is stopping, when the registry can no longer name the run: the run is the one the id's offer is bound to.
    /// Safe only because nothing can reserve the id again once the registry is closed.
    pub fn on_exit_of_id(&self, session_id: &str) {
        self.end(None, session_id);
    }

    fn end(&self, run: Option<u64>, session_id: &str) {
        let files = {
            let mut book = self.book();
            let run = run.or_else(|| book.offers.get(session_id).and_then(|offer| offer.run));
            let mut files: Vec<SessionFilePaths> = Vec::new();
            if let Some(run) = run {
                book.ended.insert(run);
                while book.ended.len() > MAX_ENDED {
                    book.ended.pop_first();
                }
                files.extend(book.runs.remove(&run).and_then(|state| state.files));
            }
            if book.offers.get(session_id).is_some_and(|offer| offer.run.is_none() || offer.run == run) {
                files.extend(book.offers.remove(session_id).and_then(|offer| offer.files));
            }
            files
        };
        for SessionFilePaths { settings, mcp_config } in files {
            remove_all(&[settings, mcp_config]);
        }
    }
}

fn remove_all(paths: &[PathBuf]) {
    for path in paths {
        remove_file_quietly(path);
    }
}

#[cfg(test)]
mod tests;
