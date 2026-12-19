// Usage: rustc -O measure-rust-prefix-kinds.rs -o p.exe, then p.exe <an existing local directory that holds repo\sub>. Prints labels and results only.
// Its output is measure-rust-prefix-kinds.txt. Built outside the repository; not part of any crate.
use std::path::Path;
fn main(){
  let base=std::env::args().nth(1).unwrap(); // C:\...\base with repo\sub inside
  let rest=&base[3..];
  let cases: Vec<(String,String)> = vec![
    ("plain repo.".into(), format!("{base}\\repo.")),
    ("device repo".into(), format!("\\\\.\\C:\\{rest}\\repo")),
    ("device repo.".into(), format!("\\\\.\\C:\\{rest}\\repo.")),
    ("device repo. sub".into(), format!("\\\\.\\C:\\{rest}\\repo.\\sub")),
    ("verbatim repo".into(), format!("\\\\?\\C:\\{rest}\\repo")),
    ("verbatim repo.".into(), format!("\\\\?\\C:\\{rest}\\repo.")),
    ("verbatimUNC repo".into(), format!("\\\\?\\UNC\\localhost\\C$\\{rest}\\repo")),
    ("verbatimUNC repo.".into(), format!("\\\\?\\UNC\\localhost\\C$\\{rest}\\repo.")),
    ("UNC repo".into(), format!("\\\\localhost\\C$\\{rest}\\repo")),
    ("UNC repo.".into(), format!("\\\\localhost\\C$\\{rest}\\repo.")),
    ("plain x.\\..\\repo".into(), format!("{base}\\x.\\..\\repo")),
  ];
  for (k,p) in cases { println!("{k:20} metadata_is_dir={:?} canonicalize_ok={}", Path::new(&p).metadata().map(|m|m.is_dir()).map_err(|e|e.kind()), std::fs::canonicalize(&p).is_ok()); }
}
