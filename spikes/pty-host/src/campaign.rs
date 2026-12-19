use crate::{arg_after, boot, launch, Launched};
use pty_spike::host::{self, GRACEFUL_KILL};
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MODES: [&str; 3] = ["acceptEdits", "plan", "auto"];
const MB: u64 = 1024 * 1024;

fn num(args: &[String], flag: &str, default: u64) -> u64 {
    arg_after(args, flag)
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn append_line(path: &Option<PathBuf>, line: &Value) {
    if let Some(p) = path {
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
        {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn percentile(sorted: &[u128], p: f64) -> u128 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).ceil() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn count(rows: &[&Value], pred: impl Fn(&Value) -> bool) -> usize {
    rows.iter().filter(|r| pred(r)).count()
}

fn list_len(v: &Value) -> usize {
    v.as_array().map_or(0, Vec::len)
}

fn kill_summary(ready: &[&Value], kind: &str) -> Value {
    let sel: Vec<&Value> = ready
        .iter()
        .copied()
        .filter(|r| r["stop"]["mode"] == kind && r["kickoff_boot"] == false)
        .collect();
    json!({
        "n": sel.len(),
        "exited": count(&sel, |r| r["stop"]["exited"] == true),
        "escalated": count(&sel, |r| r["stop"]["escalated"] == true),
        "with_descendants": count(&sel, |r| list_len(&r["stop"]["descendants_before"]) > 0),
        "descendants_seen": sel.iter().map(|r| list_len(&r["stop"]["descendants_before"])).sum::<usize>(),
        "reaped_by_host": sel.iter().map(|r| list_len(&r["stop"]["reaped"])).sum::<usize>(),
        "survivors_after": sel.iter().map(|r| list_len(&r["stop"]["survivors"])).sum::<usize>(),
    })
}

/// N sequential boots rotating modes; every 5th includes the kickoff turn, the rest are idle with alternating graceful/hard stops.
pub fn campaign(args: &[String]) -> Result<Value, String> {
    let n = num(args, "--boots", 50) as usize;
    let out = arg_after(args, "--out").map(PathBuf::from);
    let mut rows: Vec<Value> = Vec::new();
    for i in 0..n {
        let kickoff = i % 5 == 0;
        let end = if i % 5 == 3 { "hard" } else { "graceful" };
        let mut a: Vec<String> = ["--mode", MODES[i % 3], "--end", end, "--accept-trust"]
            .iter()
            .map(ToString::to_string)
            .collect();
        if !kickoff {
            a.push("--no-kickoff".into());
        }
        let mut row = boot(&a).unwrap_or_else(|e| json!({ "ready": false, "error": e }));
        row["i"] = json!(i);
        row["kickoff_boot"] = json!(kickoff);
        eprintln!("boot {i}: {row}");
        append_line(&out, &row);
        rows.push(row);
    }
    let all: Vec<&Value> = rows.iter().collect();
    let ready: Vec<&Value> = all.iter().copied().filter(|r| r["ready"] == true).collect();
    let mut times: Vec<u128> = ready
        .iter()
        .filter_map(|r| r["ready_ms"].as_u64().map(u128::from))
        .collect();
    times.sort_unstable();
    let kick: Vec<&Value> = ready
        .iter()
        .copied()
        .filter(|r| r["kickoff_boot"] == true)
        .collect();
    Ok(json!({
        "os": std::env::consts::OS,
        "boots": n,
        "ready": ready.len(),
        "footer_matches_requested": count(&ready, |r| r["footer_mode"] == r["requested_mode"]),
        "ready_ms": { "p50": percentile(&times, 0.5), "p95": percentile(&times, 0.95), "max": times.last().copied().unwrap_or(0) },
        "kickoff": {
            "n": kick.len(),
            "confirmed": count(&kick, |r| r["kickoff_confirmed"] == true),
            "byte_identical": count(&kick, |r| r["prompt_echo_byte_identical"] == true),
        },
        "graceful_idle": kill_summary(&ready, "graceful"),
        "hard": kill_summary(&ready, "hard"),
        "failed_boots": all.iter().filter(|r| r["ready"] != true).map(|r| r["i"].clone()).collect::<Vec<_>>(),
    }))
}

fn free_mb() -> u64 {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.available_memory() / MB
}

fn host_sample() -> Value {
    let me = std::process::id();
    let mut v = json!({
        "free_mem_mb": free_mb(),
        "descendants": host::descendants_of(me).len(),
    });
    #[cfg(target_os = "linux")]
    {
        v["fds"] = json!(std::fs::read_dir("/proc/self/fd").map_or(0, |d| d.count()));
        let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        for (key, field) in [("Threads:", "threads"), ("VmRSS:", "rss_kb")] {
            let n = status
                .lines()
                .find_map(|l| l.strip_prefix(key))
                .and_then(|r| r.split_whitespace().next())
                .and_then(|t| t.parse::<u64>().ok());
            v[field] = json!(n);
        }
    }
    #[cfg(windows)]
    {
        let script = format!(
            "$p=Get-Process -Id {me}; \"$($p.HandleCount) $($p.Threads.Count) $([int]($p.WorkingSet64/1KB))\""
        );
        if let Ok(o) = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .output()
        {
            let text = String::from_utf8_lossy(&o.stdout).into_owned();
            let nums: Vec<u64> = text
                .split_whitespace()
                .filter_map(|t| t.parse().ok())
                .collect();
            if let [handles, threads, rss_kb] = nums[..] {
                v["handles"] = json!(handles);
                v["threads"] = json!(threads);
                v["rss_kb"] = json!(rss_kb);
            }
        }
    }
    v
}

#[derive(Default)]
struct SoakStats {
    boots: u64,
    boot_failures: u64,
    stops: u64,
    survivors: u64,
    not_exited: u64,
}

struct SoakCfg {
    interval: Duration,
    duration: Duration,
    started: Instant,
}

impl SoakCfg {
    fn running(&self) -> bool {
        self.started.elapsed() < self.duration
    }
}

fn with_stats(stats: &Mutex<SoakStats>, f: impl FnOnce(&mut SoakStats)) {
    if let Ok(mut st) = stats.lock() {
        f(&mut st);
    }
}

fn soak_worker(w: usize, cfg: &SoakCfg, stats: &Mutex<SoakStats>, paused: &AtomicBool) {
    let mut cycle = 0usize;
    while cfg.running() {
        if paused.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_secs(5));
            continue;
        }
        let a: Vec<String> = ["--mode", MODES[(w + cycle) % 3], "--accept-trust"]
            .iter()
            .map(ToString::to_string)
            .collect();
        let Launched {
            mut s, work, ready, ..
        } = match launch(&a) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("soak w{w}: launch error {e}");
                with_stats(stats, |st| {
                    st.boots += 1;
                    st.boot_failures += 1;
                });
                std::thread::sleep(Duration::from_secs(30));
                continue;
            }
        };
        with_stats(stats, |st| {
            st.boots += 1;
            st.boot_failures += u64::from(!ready);
        });
        let hold_until = Instant::now() + cfg.interval;
        while Instant::now() < hold_until && cfg.running() {
            std::thread::sleep(Duration::from_secs(1));
        }
        let stop = if cycle.is_multiple_of(2) {
            s.stop_graceful(GRACEFUL_KILL)
        } else {
            s.kill_hard()
        };
        s.finish();
        let _ = std::fs::remove_dir_all(&work);
        with_stats(stats, |st| {
            st.stops += 1;
            st.survivors += stop.survivors.len() as u64;
            st.not_exited += u64::from(!stop.exited);
        });
        cycle += 1;
    }
}

fn write_sample(out: &Option<PathBuf>, started: Instant, paused: bool, stats: &Mutex<SoakStats>) {
    let mut sample = host_sample();
    sample["t_s"] = json!(started.elapsed().as_secs());
    sample["paused"] = json!(paused);
    with_stats(stats, |st| {
        sample["boots"] = json!(st.boots);
        sample["boot_failures"] = json!(st.boot_failures);
        sample["stops"] = json!(st.stops);
        sample["survivors"] = json!(st.survivors);
    });
    eprintln!("sample: {sample}");
    append_line(out, &sample);
}

/// Churn soak: each worker boots a session, holds it `--interval-s`, kills it (alternating graceful/hard) and respawns until `--duration-s`.
pub fn soak(args: &[String]) -> Result<Value, String> {
    let workers = num(args, "--sessions", 4) as usize;
    let sample_every = Duration::from_secs(num(args, "--sample-s", 300));
    let min_start_mb = num(args, "--min-free-start-mb", 0);
    let pause_below_mb = num(args, "--pause-below-mb", 0);
    let out = arg_after(args, "--out").map(PathBuf::from);
    if free_mb() < min_start_mb {
        return Err(format!(
            "free memory {} MB below the start floor {min_start_mb} MB",
            free_mb()
        ));
    }
    let cfg = Arc::new(SoakCfg {
        interval: Duration::from_secs(num(args, "--interval-s", 1800)),
        duration: Duration::from_secs(num(args, "--duration-s", 14400)),
        started: Instant::now(),
    });
    let stats = Arc::new(Mutex::new(SoakStats::default()));
    let paused = Arc::new(AtomicBool::new(false));
    let handles: Vec<_> = (0..workers)
        .map(|w| {
            let (cfg, stats, paused) = (Arc::clone(&cfg), Arc::clone(&stats), Arc::clone(&paused));
            std::thread::spawn(move || soak_worker(w, &cfg, &stats, &paused))
        })
        .collect();
    let mut min_free = u64::MAX;
    let mut pause_episodes = 0u64;
    let mut next_sample = Instant::now();
    while handles.iter().any(|h| !h.is_finished()) {
        std::thread::sleep(Duration::from_secs(1));
        let f = free_mb();
        min_free = min_free.min(f);
        if pause_below_mb > 0 {
            // Pause respawns with a 1 GB margin above the hard floor, resume with 1 GB of hysteresis.
            let was = paused.load(Ordering::Relaxed);
            let now = if was {
                f < pause_below_mb + 2048
            } else {
                f < pause_below_mb + 1024
            };
            pause_episodes += u64::from(now && !was);
            paused.store(now, Ordering::Relaxed);
        }
        if Instant::now() >= next_sample {
            next_sample = Instant::now() + sample_every;
            write_sample(&out, cfg.started, paused.load(Ordering::Relaxed), &stats);
        }
    }
    for h in handles {
        let _ = h.join();
    }
    write_sample(&out, cfg.started, false, &stats);
    let st = stats.lock().map_err(|_| "stats poisoned".to_string())?;
    Ok(json!({
        "os": std::env::consts::OS, "sessions": workers, "duration_s": cfg.started.elapsed().as_secs(),
        "boots": st.boots, "boot_failures": st.boot_failures, "stops": st.stops,
        "survivors": st.survivors, "not_exited": st.not_exited,
        "min_free_mem_mb_observed": min_free, "pause_episodes": pause_episodes,
        "final_sample": host_sample(),
    }))
}
