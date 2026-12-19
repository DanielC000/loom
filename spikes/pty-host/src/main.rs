use pty_spike::argv::{
    build_spawn_args, command_line_len, preflight_windows_command_line, WINDOWS_COMMAND_LINE_LIMIT,
};
use pty_spike::host::{self, Session, SpawnOpts, GRACEFUL_KILL};
use pty_spike::screen::{
    collapse_boot, detect_blocking_dialog, detect_permission_mode, is_workspace_trust_dialog,
    prompt_echo, Mode,
};
use pty_spike::settings;
mod campaign;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

static SCRATCH_SEQ: AtomicU64 = AtomicU64::new(0);
const KICKOFF: &str = "Spike kickoff. Reply with only the word OK.";

pub(crate) fn arg_after(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn scratch_dir(tag: &str) -> Result<PathBuf, String> {
    let base = std::env::var_os("LOOM_SCRATCH_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let seq = SCRATCH_SEQ.fetch_add(1, Ordering::Relaxed);
    let d = base.join(format!("pty-spike-{tag}-{}-{seq}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

pub(crate) struct Launched {
    pub(crate) s: Session,
    pub(crate) events: PathBuf,
    pub(crate) work: PathBuf,
    pub(crate) ready: bool,
    pub(crate) t0: Instant,
    pub(crate) result: serde_json::Value,
}

pub(crate) fn launch(args: &[String]) -> Result<Launched, String> {
    let mode = arg_after(args, "--mode").unwrap_or_else(|| "acceptEdits".into());
    let accept_trust = args.iter().any(|a| a == "--accept-trust");
    let bin = std::env::var_os("LOOM_CLAUDE_BIN")
        .map(PathBuf::from)
        .or_else(|| host::find_on_path(&["claude.exe", "claude"]))
        .ok_or("claude not found")?;
    let work = scratch_dir("boot")?;
    let cwd = arg_after(args, "--cwd")
        .map(PathBuf::from)
        .unwrap_or_else(|| work.clone());
    let events = work.join("events.jsonl");
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let settings_path =
        settings::write_session_settings(&work, &exe, &events, &mode).map_err(|e| e.to_string())?;
    let cli_args = build_spawn_args(
        &settings_path.to_string_lossy(),
        &mode,
        r#"{"mcpServers":{}}"#,
    );
    if cfg!(windows) {
        preflight_windows_command_line(&bin.to_string_lossy(), &cli_args)?;
    }
    let env = host::claude_env(std::env::vars());

    let t0 = Instant::now();
    let mut s = Session::spawn(&SpawnOpts {
        bin,
        args: cli_args,
        cwd,
        env,
    })
    .inspect_err(|_| {
        let _ = std::fs::remove_dir_all(&work);
    })?;
    let mut trust_attempts = 0;
    let mut last_len = 0;
    let mut settled_since = Instant::now();
    let mut last_attempt: Option<Instant> = None;
    let ready = host::wait_until(Duration::from_secs(45), || {
        let len = s.output().len();
        if len != last_len {
            last_len = len;
            settled_since = Instant::now();
        }
        let idle = settled_since.elapsed() > Duration::from_millis(400);
        let retry_due = last_attempt.is_none_or(|t| t.elapsed() > Duration::from_secs(2));
        if accept_trust
            && trust_attempts < 3
            && idle
            && retry_due
            && is_workspace_trust_dialog(&collapse_boot(&s.output_tail(8192)))
        {
            trust_attempts += 1;
            last_attempt = Some(Instant::now());
            let _ = s.write(b"\x1b[B");
            std::thread::sleep(Duration::from_millis(200));
            let _ = s.write(b"\r");
        }
        host::has_event(&events, "SessionStart")
    });
    let result = json!({ "ready": ready, "ready_ms": t0.elapsed().as_millis(), "requested_mode": mode, "trust_attempts": trust_attempts });
    Ok(Launched {
        s,
        events,
        work,
        ready,
        t0,
        result,
    })
}

pub(crate) fn boot(args: &[String]) -> Result<serde_json::Value, String> {
    let mode = arg_after(args, "--mode").unwrap_or_else(|| "acceptEdits".into());
    let end = arg_after(args, "--end").unwrap_or_else(|| "graceful".into());
    let record = arg_after(args, "--record").map(PathBuf::from);
    let no_kickoff = args.iter().any(|a| a == "--no-kickoff");
    let Launched {
        mut s,
        events,
        work,
        ready,
        t0,
        mut result,
    } = launch(args)?;
    if ready {
        let mut landed = Mode::Unknown;
        host::wait_until(Duration::from_secs(10), || {
            landed = detect_permission_mode(&s.output_tail(8192));
            landed != Mode::Unknown
        });
        result["footer_mode"] = json!(landed.as_str());
        result["footer_ms"] = json!(t0.elapsed().as_millis());
        if !no_kickoff {
            std::thread::sleep(Duration::from_millis(500));
            let t1 = Instant::now();
            s.submit(KICKOFF).map_err(|e| e.to_string())?;
            let confirmed = host::wait_until(Duration::from_secs(20), || {
                host::has_event(&events, "UserPromptSubmit")
            });
            result["kickoff_confirmed"] = json!(confirmed);
            result["kickoff_confirm_ms"] = json!(t1.elapsed().as_millis());
            if let Some(e) = host::read_events(&events)
                .iter()
                .find(|e| e["hook_event_name"] == "UserPromptSubmit")
            {
                result["prompt_echo_byte_identical"] =
                    json!(prompt_echo(KICKOFF, e["prompt"].as_str().unwrap_or("")).byte_identical);
            }
        }
    } else if let Some(d) = detect_blocking_dialog(&collapse_boot(&s.output_tail(8192))) {
        result["blocked_on_dialog"] = json!(d);
    }
    let stop = if end == "hard" {
        s.kill_hard()
    } else {
        s.stop_graceful(GRACEFUL_KILL)
    };
    result["stop"] = json!({
        "mode": end, "exited": stop.exited, "escalated": stop.escalated, "exit_ms": stop.exit_ms,
        "descendants_before": stop.descendants_before.iter().map(|p| p.name.clone()).collect::<Vec<_>>(),
        "reaped": stop.reaped.iter().map(|p| p.name.clone()).collect::<Vec<_>>(),
        "survivors": stop.survivors.iter().map(|p| p.name.clone()).collect::<Vec<_>>(),
    });
    let out = s.finish();
    result["output_bytes"] = json!(out.len());
    if let Some(dir) = record {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let stem = format!("{}-{mode}", std::env::consts::OS);
        std::fs::write(dir.join(format!("{stem}.bin")), &out).map_err(|e| e.to_string())?;
        if let Some(e) = host::read_events(&events)
            .iter()
            .find(|e| e["hook_event_name"] == "UserPromptSubmit")
        {
            std::fs::write(
                dir.join(format!("{stem}.prompt.txt")),
                e["prompt"].as_str().unwrap_or(""),
            )
            .map_err(|e| e.to_string())?;
        }
    }
    let _ = std::fs::remove_dir_all(&work);
    Ok(result)
}

/// Real spawns of this binary at exactly the limit and one over it.
fn argv_check() -> Result<serde_json::Value, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_s = exe.to_string_lossy().into_owned();
    let mut rows = Vec::new();
    for target in [WINDOWS_COMMAND_LINE_LIMIT, WINDOWS_COMMAND_LINE_LIMIT + 1] {
        let mut args = vec!["noop".to_string(), String::new()];
        let base = command_line_len(&exe_s, &args);
        args[1] = "a".repeat(target - base + 2);
        let len = command_line_len(&exe_s, &args);
        let preflight_ok = preflight_windows_command_line(&exe_s, &args).is_ok();
        let spawn = Session::spawn(&SpawnOpts {
            bin: exe.clone(),
            args,
            cwd: std::env::temp_dir(),
            env: host::claude_env(std::env::vars()),
        });
        let (spawned, err) = match spawn {
            Ok(mut s) => {
                host::wait_until(Duration::from_secs(5), || !s.is_alive());
                s.finish();
                (true, String::new())
            }
            Err(e) => (false, e),
        };
        rows.push(json!({ "len": len, "preflight_ok": preflight_ok, "real_spawn_ok": spawned, "spawn_error": err }));
    }
    Ok(json!({ "limit": WINDOWS_COMMAND_LINE_LIMIT, "cases": rows }))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("hook") => {
            if let Err(e) = args.get(1).map(|p| settings::relay_hook(std::path::Path::new(p))).unwrap_or(Ok(())) {
                eprintln!("hook: {e}");
            }
            return;
        }
        Some("noop") => return,
        Some("boot") => boot(&args),
        Some("argv-check") => argv_check(),
        Some("campaign") => campaign::campaign(&args),
        Some("soak") => campaign::soak(&args),
        _ => Err("usage: pty-spike boot [--mode M] [--end graceful|hard] [--record DIR] [--cwd D] [--accept-trust] [--no-kickoff] | argv-check".into()),
    };
    match result {
        Ok(v) => println!("{v}"),
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(1);
        }
    }
}
