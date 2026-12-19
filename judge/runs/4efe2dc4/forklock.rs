// Standalone probe (rustc forklock.rs): does a concurrent fork+exec in another thread keep a dropped flock alive?
// Locker threads: open daemon.lock, try_lock, drop, try_lock again on a new open file description. Spawner threads: Command::new("true").status().
// Usage: forklock <lockers> <spawners> <seconds>. Prints the count of "relock after drop failed" with and without spawners' pressure.
use std::fs::{File, OpenOptions, TryLockError};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn open(path: &std::path::Path) -> File {
    OpenOptions::new().create(true).write(true).truncate(false).open(path).expect("open")
}

fn main() {
    let args: Vec<u64> = std::env::args().skip(1).map(|a| a.parse().expect("number")).collect();
    let (lockers, spawners, seconds) = (args[0], args[1], args[2]);
    let base = std::env::temp_dir().join(format!("forklock-{}", std::process::id()));
    std::fs::create_dir_all(&base).expect("dir");
    let stop = Arc::new(AtomicBool::new(false));
    let (rounds, failures, spawned) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let mut handles = Vec::new();
    for id in 0..lockers {
        let (stop, rounds, failures) = (stop.clone(), rounds.clone(), failures.clone());
        let path = base.join(format!("lock{id}"));
        handles.push(std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let first = open(&path);
                match first.try_lock() {
                    Ok(()) => {}
                    Err(TryLockError::WouldBlock) => {
                        failures.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                    Err(TryLockError::Error(e)) => panic!("{e}"),
                }
                drop(first);
                let second = open(&path);
                if matches!(second.try_lock(), Err(TryLockError::WouldBlock)) {
                    failures.fetch_add(1, Ordering::Relaxed);
                }
                rounds.fetch_add(1, Ordering::Relaxed);
            }
        }));
    }
    for _ in 0..spawners {
        let (stop, spawned) = (stop.clone(), spawned.clone());
        handles.push(std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                Command::new("true").status().expect("spawn");
                spawned.fetch_add(1, Ordering::Relaxed);
            }
        }));
    }
    let end = Instant::now() + Duration::from_secs(seconds);
    while Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    stop.store(true, Ordering::Relaxed);
    for handle in handles {
        handle.join().expect("join");
    }
    std::fs::remove_dir_all(&base).unwrap_or_default();
    println!(
        "lockers={lockers} spawners={spawners} rounds={} relock_failures={} children_spawned={}",
        rounds.load(Ordering::Relaxed),
        failures.load(Ordering::Relaxed),
        spawned.load(Ordering::Relaxed)
    );
}
