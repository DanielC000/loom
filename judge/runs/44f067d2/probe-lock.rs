use std::fs::{File, OpenOptions, TryLockError};
use std::path::PathBuf;

fn open(p: &PathBuf) -> std::io::Result<File> {
    OpenOptions::new().create(true).write(true).truncate(false).open(p)
}

fn main() {
    let root = std::env::temp_dir().join(format!("loom-lprobe-44f067d2-{}", std::process::id()));
    std::fs::create_dir_all(&root).expect("mkdir");
    let r = root.to_string_lossy().into_owned();
    let drive = &r[0..1];
    let rest = &r[2..];
    let scrub = |s: String| s.replace(&r, "<T>").replace(rest, "<T>");
    let real = open(&root.join("daemon.lock")).expect("open real");
    println!("real holder try_lock: {:?}", real.try_lock().map_err(|e| matches!(e, TryLockError::WouldBlock)));
    for (name, base) in [("localhost", format!(r"\\localhost\{drive}${rest}")), ("loopback4", format!(r"\\127.0.0.1\{drive}${rest}")), ("ext_unc", format!(r"\\?\UNC\localhost\{drive}${rest}"))] {
        let alias = PathBuf::from(&base).join("daemon.lock");
        match open(&alias) {
            Err(e) => println!("{name:<10} open failed: {}", scrub(e.to_string())),
            Ok(f) => match f.try_lock() {
                Ok(()) => println!("{name:<10} alias try_lock: ACQUIRED (the alias does NOT collide with the real holder)"),
                Err(TryLockError::WouldBlock) => println!("{name:<10} alias try_lock: WouldBlock (collides with the real holder)"),
                Err(TryLockError::Error(e)) => println!("{name:<10} alias try_lock: error {}", scrub(e.to_string())),
            },
        }
    }
    drop(real);
    std::fs::remove_dir_all(&root).ok();
}
