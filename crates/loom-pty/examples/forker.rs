//! Test child: fans out into a tree of grandchildren as fast as it can, then sleeps for an hour (far past any test bound, so a
//! natural exit can never be mistaken for a kill).
//! `forker <marker> <depth> [flags]`. The marker rides argv so tests can count survivors from the OS process table.
//! - `--ignore-ctrl-c`: this tree ignores Ctrl-C.
//! - `--ignore-hangup`: (POSIX) this tree ignores SIGHUP, so the kernel's hangup when the session leader exits cannot end it.
//! - `--detached`: (Windows) grandchildren start with no console, so only a job can reach them.
//! - `--exit-after-ctrl-c <n>`: the root exits 0 on its n-th Ctrl-C and ignores the earlier ones (so a retry pair is needed).
//! - `--exit-on-etx`: the root puts its terminal in raw mode and exits 0 when it reads the byte `0x03`, as claude does.
//! - `--exit-after-ms <ms>`: the root exits 0 after that long, leaving its grandchildren running.
// A test child: blocking spawn and sleep are the point, and it never runs inside the daemon's async runtime.
#![allow(unsafe_code, clippy::disallowed_methods)]

use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

const FAN_OUT: usize = 3;
const SLEEP: Duration = Duration::from_secs(3600);

static CTRL_C_SEEN: AtomicU32 = AtomicU32::new(0);
static EXIT_AT: AtomicU32 = AtomicU32::new(0);

fn flag_value(args: &[String], flag: &str) -> Option<u64> {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).and_then(|v| v.parse().ok())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (Some(marker), Some(depth)) = (args.get(1), args.get(2).and_then(|d| d.parse::<u32>().ok())) else {
        return;
    };
    let ignore = args.iter().any(|a| a == "--ignore-ctrl-c");
    let detached = args.iter().any(|a| a == "--detached");
    if ignore {
        ignore_ctrl_c();
    } else {
        default_ctrl_c();
    }
    let hangup = args.iter().any(|a| a == "--ignore-hangup");
    if hangup {
        ignore_hangup();
    }
    if let Some(n) = flag_value(&args, "--exit-after-ctrl-c") {
        EXIT_AT.store(n as u32, Ordering::SeqCst);
        count_ctrl_c();
    }
    let etx = args.iter().any(|a| a == "--exit-on-etx");
    if etx {
        raw_input();
    }
    println!("forker-up");
    let exe = std::env::current_exe().unwrap_or_default();
    let kids: Vec<_> = if depth == 0 {
        Vec::new()
    } else {
        (0..FAN_OUT)
            .filter_map(|_| {
                let mut c = Command::new(&exe);
                c.args([marker, &(depth - 1).to_string()]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
                if ignore {
                    c.arg("--ignore-ctrl-c");
                }
                if hangup {
                    c.arg("--ignore-hangup");
                }
                if detached {
                    c.arg("--detached");
                    detach(&mut c);
                }
                c.spawn().ok()
            })
            .collect()
    };
    if etx {
        read_until_etx();
        std::process::exit(0);
    }
    std::thread::sleep(flag_value(&args, "--exit-after-ms").map_or(SLEEP, Duration::from_millis));
    drop(kids);
    std::process::exit(0);
}

#[cfg(windows)]
fn on_ctrl_c() {
    if CTRL_C_SEEN.fetch_add(1, Ordering::SeqCst) + 1 >= EXIT_AT.load(Ordering::SeqCst) {
        std::process::exit(0);
    }
}

#[cfg(windows)]
fn ignore_ctrl_c() {
    // SAFETY: a null handler with TRUE makes this process (and children it creates) ignore Ctrl-C; no memory is touched.
    unsafe { windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 1) };
}

/// A parent started with `CREATE_NEW_PROCESS_GROUP` hands every descendant a console that drops Ctrl-C before any handler runs.
#[cfg(windows)]
fn default_ctrl_c() {
    // SAFETY: a null handler with FALSE restores normal Ctrl-C processing for this process; no memory is touched.
    unsafe { windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 0) };
}

#[cfg(unix)]
fn default_ctrl_c() {}

#[cfg(unix)]
fn ignore_hangup() {
    // SAFETY: SIG_IGN for SIGHUP is inherited across fork and exec; no memory is touched.
    unsafe { libc::signal(libc::SIGHUP, libc::SIG_IGN) };
}

#[cfg(windows)]
fn ignore_hangup() {}

#[cfg(windows)]
fn count_ctrl_c() {
    use windows_sys::Win32::System::Console::{SetConsoleCtrlHandler, CTRL_C_EVENT};
    unsafe extern "system" fn handler(kind: u32) -> i32 {
        if kind == CTRL_C_EVENT {
            on_ctrl_c();
            return 1;
        }
        0
    }
    // SAFETY: `handler` is a valid PHANDLER_ROUTINE for the life of the process.
    unsafe { SetConsoleCtrlHandler(Some(handler), 1) };
}

#[cfg(windows)]
fn raw_input() {
    use windows_sys::Win32::System::Console::{GetConsoleMode, GetStdHandle, SetConsoleMode, STD_INPUT_HANDLE};
    const ENABLE_PROCESSED_INPUT: u32 = 0x1;
    const ENABLE_LINE_INPUT: u32 = 0x2;
    const ENABLE_ECHO_INPUT: u32 = 0x4;
    // SAFETY: the standard-input handle is queried and its mode read and written through a live out-pointer.
    unsafe {
        let stdin = GetStdHandle(STD_INPUT_HANDLE);
        let mut mode = 0u32;
        if GetConsoleMode(stdin, &mut mode) != 0 {
            SetConsoleMode(stdin, mode & !(ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT));
        }
    }
}

#[cfg(windows)]
fn read_until_etx() {
    use std::io::Read;
    let mut byte = [0u8; 1];
    let mut input = std::io::stdin();
    while input.read(&mut byte).is_ok_and(|n| n == 1) {
        if byte[0] == 0x03 {
            return;
        }
    }
}

#[cfg(windows)]
fn detach(c: &mut Command) {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    c.creation_flags(DETACHED_PROCESS);
}

#[cfg(unix)]
fn ignore_ctrl_c() {
    // SAFETY: SIG_IGN for SIGINT is inherited across fork and exec; no memory is touched.
    unsafe { libc::signal(libc::SIGINT, libc::SIG_IGN) };
}

#[cfg(unix)]
fn count_ctrl_c() {
    extern "C" fn handler(_: libc::c_int) {
        // `_exit` and an atomic are async-signal-safe; `process::exit` is not.
        if CTRL_C_SEEN.fetch_add(1, Ordering::SeqCst) + 1 >= EXIT_AT.load(Ordering::SeqCst) {
            // SAFETY: `_exit` takes an integer and never returns.
            unsafe { libc::_exit(0) };
        }
    }
    // SAFETY: installing a handler that only touches atomics and calls `_exit`.
    unsafe { libc::signal(libc::SIGINT, handler as *const () as libc::sighandler_t) };
}

#[cfg(unix)]
fn raw_input() {
    // SAFETY: termios is plain data filled by `tcgetattr`; the calls act on this process's own terminal on fd 0.
    unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(0, &mut t) == 0 {
            libc::cfmakeraw(&mut t);
            libc::tcsetattr(0, libc::TCSANOW, &t);
        }
    }
}

#[cfg(unix)]
fn read_until_etx() {
    let mut byte = [0u8; 1];
    loop {
        // SAFETY: reads at most one byte into a live one-byte buffer from fd 0.
        let n = unsafe { libc::read(0, byte.as_mut_ptr().cast(), 1) };
        if n <= 0 || byte[0] == 0x03 {
            return;
        }
    }
}

#[cfg(unix)]
fn detach(_: &mut Command) {}
