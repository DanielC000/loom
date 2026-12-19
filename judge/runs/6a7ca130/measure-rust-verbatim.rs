// Usage: rustc -O measure-rust-verbatim.rs -o p.exe, then p.exe <the directory measure-node-verbatim.mjs was given>. Prints labels and results only.
// Its output is measure-rust-verbatim.txt. Built outside the repository; not part of any crate.
use std::path::Path;
use std::process::Command;

fn main() {
    let base = std::env::args().nth(1).unwrap();
    let drive = &base[..2];
    let rest = &base[3..];
    let kinds: Vec<(&str, String)> = vec![
        ("plain", format!("{base}\\")),
        ("verbatim \\\\?\\", format!("\\\\?\\{drive}\\{rest}\\")),
        ("verbatim UNC \\\\?\\UNC\\localhost\\C$", format!("\\\\?\\UNC\\localhost\\{}$\\{rest}\\", &drive[..1])),
    ];
    for (kind, head) in &kinds {
        for tail in ["repo", "x.\\..\\repo", "repo\\.", "repo\\.\\"] {
            let p = format!("{head}{tail}");
            let meta = Path::new(&p).metadata().map(|m| m.is_dir()).map_err(|e| e.kind());
            let canon = std::fs::canonicalize(&p).is_ok();
            let git = match Command::new("git").args(["rev-parse", "--is-inside-work-tree"]).current_dir(&p).output() {
                Ok(o) => format!("exit{:?}:{}", o.status.code(), String::from_utf8_lossy(&o.stdout).trim()),
                Err(e) => format!("{:?}", e.kind()),
            };
            println!("{kind:40} {:16} metadata_is_dir={meta:?} canonicalize_ok={canon} gitCwd={git}", format!("{tail:?}"));
        }
    }
}
