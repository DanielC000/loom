//! Finding the claude executable as a Node-absolute path: a pty spawn on Windows does not search `PATH`, so the name is resolved here first. TS:
//! `resolveExecutable` (pty/resolve-bin.ts) called with `LOOM_CLAUDE_BIN || "claude"` (pty/host.ts `createPty`).
//! @decision 310e1572 — no resolve cache and no bare-name fallback: a `PATH` scan is a few stats on the blocking pool, and a name that is not found is `None`.

use std::path::{Path, PathBuf};

use loom_engine::{env_names_match, resolve, EnvPlatform};

use crate::env::{Env, Inherited};

const DEFAULT_NAME: &str = "claude";
const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

/// What a name is searched through: the platform's rules and the two variables, already chosen by the caller.
pub struct BinSearch<'a> {
    pub platform: EnvPlatform,
    pub path: Option<&'a str>,
    pub pathext: Option<&'a str>,
}

/// Node's `path.isAbsolute` for `platform`: on Windows `\x`, `/x` and `C:\x` are absolute and `C:x` is not.
fn is_absolute_name(name: &str, platform: EnvPlatform) -> bool {
    match platform {
        EnvPlatform::Posix => name.starts_with('/'),
        EnvPlatform::Windows => {
            let bytes = name.as_bytes();
            name.starts_with(['/', '\\'])
                || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\'))
        }
    }
}

/// Node's `path.extname(name).length > 0` for a name with no separator: a dot after the first character, past a leading drive (`C:.x` has none).
fn has_extension(name: &str) -> bool {
    let bytes = name.as_bytes();
    let base = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' { &name[2..] } else { name };
    base != ".." && base.rfind('.').is_some_and(|dot| dot > 0)
}

/// `path.join(dir, file)` as far as a `PATH` entry needs it: on Windows the text of `dir`, a `\` unless it ends in one, then `file`, so a bare
/// drive entry `C:` gives `C:\file` (`Path::join` would give the drive-relative `C:file`). POSIX joins as `Path` does.
fn candidate(dir: &str, file: &str, platform: EnvPlatform) -> PathBuf {
    match platform {
        EnvPlatform::Posix => Path::new(dir).join(file),
        EnvPlatform::Windows => {
            let dir = dir.replace('/', "\\");
            let separator = if dir.ends_with('\\') { "" } else { "\\" };
            PathBuf::from(format!("{dir}{separator}{file}"))
        }
    }
}

/// The executable `name` names, or `None` when nothing does. An absolute name is returned as given, a name holding a separator is resolved
/// against the working directory with `..` folded, and any other name is looked for in each `PATH` directory in order: on Windows with each
/// `PATHEXT` suffix in order (none when the name already has an extension), on POSIX as it stands. `exists` says whether a candidate is there.
pub fn resolve_executable(name: &str, search: &BinSearch, exists: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    if is_absolute_name(name, search.platform) {
        return Some(PathBuf::from(name));
    }
    if name.contains(['/', '\\']) {
        return Some(resolve(Path::new(name)));
    }
    let windows = search.platform == EnvPlatform::Windows;
    let separator = if windows { ';' } else { ':' };
    let suffixes: Vec<&str> = if !windows || has_extension(name) {
        vec![""]
    } else {
        search.pathext.filter(|text| !text.is_empty()).unwrap_or(DEFAULT_PATHEXT).split(';').filter(|ext| !ext.is_empty()).collect()
    };
    search
        .path
        .unwrap_or_default()
        .split(separator)
        .filter(|dir| !dir.is_empty())
        .find_map(|dir| suffixes.iter().map(|suffix| candidate(dir, &format!("{name}{suffix}"), search.platform)).find(|path| exists(path)))
}

/// The first non-empty value of the inherited variable called `name`, folded to the platform's case rule.
pub(crate) fn inherited_text(inherited: &Inherited, name: &str, platform: EnvPlatform) -> Option<String> {
    inherited
        .0
        .iter()
        .filter_map(|(key, value)| Some((key.to_str()?, value.to_str()?)))
        .find(|(key, _)| env_names_match(key, name, platform))
        .map(|(_, value)| value.to_owned())
        .filter(|value| !value.is_empty())
}

/// A hit Node's `isAbsolute` accepts stays as it is (a rooted Windows name without a drive too, as TS returns it); any other hit, a relative `PATH`
/// entry's, is resolved against the working directory, where TS returns it relative.
fn node_absolute(found: PathBuf, platform: EnvPlatform) -> PathBuf {
    if found.to_str().is_some_and(|text| is_absolute_name(text, platform)) {
        found
    } else {
        resolve(&found)
    }
}

/// The configured claude (`LOOM_CLAUDE_BIN`, else `claude`), Node-absolute: a name or hit that `isAbsolute` accepts is returned as given, and a hit
/// under a relative `PATH` entry is resolved against the working directory. `PATH` and `PATHEXT` come from the daemon's boot snapshot, where
/// the reference reads them live. `None` when nothing is found, which the prepare step refuses as a missing claude.
pub async fn resolve_claude_bin(env: &Env) -> Option<PathBuf> {
    let platform = EnvPlatform::current();
    let name = env.claude_bin.clone().unwrap_or_else(|| DEFAULT_NAME.to_owned());
    let path = inherited_text(&env.inherited, "PATH", platform).or_else(|| inherited_text(&env.inherited, "Path", platform));
    let pathext = inherited_text(&env.inherited, "PATHEXT", platform);
    let search = tokio::task::spawn_blocking(move || {
        let search = BinSearch { platform, path: path.as_deref(), pathext: pathext.as_deref() };
        resolve_executable(&name, &search, &|path| path.is_file()).map(|found| node_absolute(found, platform))
    });
    match search.await {
        Ok(found) => found,
        Err(error) => {
            tracing::error!(panicked = error.is_panic(), "[claude-bin] the executable search did not finish - no claude resolved");
            None
        }
    }
}

#[cfg(test)]
mod tests;
