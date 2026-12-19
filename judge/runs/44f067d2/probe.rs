use std::path::{Path, PathBuf};

// copy of loom-engine fspath.rs without_verbatim_prefix, Windows-only here
fn strip(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy().into_owned();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    p
}

fn canonical_home(p: &Path) -> String {
    match std::fs::canonicalize(p).map(strip) {
        Ok(r) => r.to_string_lossy().to_lowercase(),
        Err(e) => format!("ERR {:?} {}", e.kind(), e),
    }
}

fn main() {
    let root = std::env::temp_dir().join(format!("loom-rprobe-44f067d2-{}", std::process::id()));
    let home = root.join("acct").join(".loom");
    std::fs::create_dir_all(&home).expect("mkdir");
    let r = root.to_string_lossy().into_owned();
    let drive = &r[0..1];
    let rest = &r[2..];
    let forms = [
        ("local", r.clone()),
        ("localhost", format!(r"\\localhost\{drive}${rest}")),
        ("loopback4", format!(r"\\127.0.0.1\{drive}${rest}")),
        ("ext_unc", format!(r"\\?\UNC\localhost\{drive}${rest}")),
        ("ext_local", format!(r"\\?\{r}")),
    ];
    let scrub = |s: String| s.replace(&r.to_lowercase(), "<t>").replace(&rest.to_lowercase(), "<t>").replace(&r, "<T>").replace(rest, "<T>");
    for (name, form) in forms {
        let spelling = PathBuf::from(&form).join("acct").join(".loom");
        println!("{name:<10} canonical_home = {}", scrub(canonical_home(&spelling)));
    }
    std::fs::remove_dir_all(&root).ok();
}
