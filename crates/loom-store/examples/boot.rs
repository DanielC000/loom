//! Boots each home named on the command line through `Store::boot`, the way the daemon will. With `--hold` it then
//! prints `ready` and keeps the store (and so the home lock) until stdin closes.
//! `judge/tools/store-migration-compare.mjs` and `tests/two_process.rs` drive it.

use std::io::{Read, Write};
use std::path::PathBuf;

use loom_store::Store;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), loom_store::StoreError> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let hold = args.iter().any(|a| a == "--hold");
    let mut stores = Vec::new();
    for home in args.iter().filter(|a| *a != "--hold").map(PathBuf::from) {
        stores.push(Store::boot(&home).await?);
    }
    if hold {
        println!("ready");
        std::io::stdout().flush()?;
        tokio::task::spawn_blocking(|| std::io::stdin().read_to_end(&mut Vec::new())).await.unwrap_or(Ok(0))?;
    }
    Ok(())
}
