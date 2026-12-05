//! The loopback secret: a random token kept in `<LOOM_HOME>/gateway-loopback.key`, required by human-only routes.
//!
//! It is created once and reused on every later boot, so a restart never invalidates a credential a browser or script already holds.
//! On Unix the file is created owner-only (0600); a secret readable by other local users would let any of them stop the daemon.

use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::sync::Arc;

use subtle::ConstantTimeEq;

#[derive(Clone)]
pub struct LoopbackSecret(Arc<str>);

#[allow(clippy::disallowed_methods)] // read once at boot, before the gateway serves
fn read_existing(path: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(s) if !s.trim().is_empty() => Ok(Some(s.trim().to_owned())),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn new_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

fn random_hex() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(bytes.iter().fold(String::with_capacity(64), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    }))
}

impl LoopbackSecret {
    /// Reads the secret at `path`, or creates it (owner-only on Unix) when the file is absent or empty.
    #[allow(clippy::disallowed_methods)] // runs once at boot, before the gateway serves
    pub fn load_or_create(path: &Path) -> io::Result<Self> {
        if let Some(existing) = read_existing(path)? {
            return Ok(Self(existing.into()));
        }
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let secret = random_hex()?;
        // `create_new` fails when another process created the file first; that writer's secret is the one to use
        let created = new_options().create_new(true).open(path);
        let mut file = match created {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => match read_existing(path)? {
                Some(raced) => return Ok(Self(raced.into())),
                // an empty file is not a secret: rewrite it, still owner-only
                None => new_options().truncate(true).open(path)?,
            },
            Err(e) => return Err(e),
        };
        // a mode requested at open applies only to a file that is created, so an existing empty file is tightened here
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        file.write_all(secret.as_bytes())?;
        Ok(Self(secret.into()))
    }

    pub fn matches(&self, presented: &str) -> bool {
        self.0.as_bytes().ct_eq(presented.as_bytes()).into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("loom-secret-{tag}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("gateway-loopback.key");
        let _ = fs::remove_file(&path);
        path
    }

    #[test]
    fn the_written_secret_matches_and_nothing_else_does() {
        let path = temp_path("match");
        let secret = LoopbackSecret::load_or_create(&path).unwrap();
        let written = fs::read_to_string(&path).unwrap();
        assert_eq!(written.len(), 64);
        assert!(secret.matches(&written));
        assert!(!secret.matches(&written[1..]));
        assert!(!secret.matches(""));
    }

    #[test]
    fn a_second_boot_reuses_the_secret_instead_of_rotating_it() {
        let path = temp_path("reuse");
        let first = LoopbackSecret::load_or_create(&path).unwrap();
        let on_disk = fs::read_to_string(&path).unwrap();
        let second = LoopbackSecret::load_or_create(&path).unwrap();
        assert!(second.matches(&on_disk) && first.matches(&on_disk));
        assert_eq!(fs::read_to_string(&path).unwrap(), on_disk);
    }

    #[test]
    fn an_empty_file_is_replaced_by_a_real_secret() {
        let path = temp_path("empty");
        fs::write(&path, "").unwrap();
        let secret = LoopbackSecret::load_or_create(&path).unwrap();
        assert!(secret.matches(&fs::read_to_string(&path).unwrap()));
    }

    #[cfg(unix)]
    #[test]
    fn the_secret_file_is_owner_only_not_world_readable() {
        use std::os::unix::fs::PermissionsExt;
        let path = temp_path("mode");
        LoopbackSecret::load_or_create(&path).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn an_empty_file_that_was_world_readable_is_tightened_when_it_is_rewritten() {
        use std::os::unix::fs::PermissionsExt;
        let path = temp_path("empty-mode");
        fs::write(&path, "").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        LoopbackSecret::load_or_create(&path).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
