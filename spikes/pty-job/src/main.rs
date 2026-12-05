//! Risk-5 proof (card 42b82bf0): can a ConPTY child start inside a Job Object so that
//! no grandchild escapes? Spike code, not production: `unsafe` is local to this file.
//!
//! Shapes (each runs N spawn+kill cycles against a fast-forking child):
//!   pp-after        portable-pty spawn, then AssignProcessToJobObject   (control, natural window)
//!   pp-after-wide   same, with 100 ms injected between spawn and assign (positive control)
//!   own-joblist     own ConPTY + PROC_THREAD_ATTRIBUTE_JOB_LIST
//!   own-suspended   own ConPTY + CREATE_SUSPENDED -> assign -> resume
//!   own-susp-wide   same, with 100 ms between create and assign
//!   bare-kill       own ConPTY, no job, kill only the root (instrument control)
#![cfg_attr(not(windows), allow(unused))]

#[cfg(not(windows))]
fn main() {
    eprintln!("windows only");
}

#[cfg(windows)]
fn main() {
    win::run();
}

#[cfg(windows)]
mod win {
    use std::ffi::{c_void, OsString};
    use std::io::{Read, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Console::{
        ClosePseudoConsole, CreatePseudoConsole, COORD, HPCON,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, InitializeProcThreadAttributeList,
        OpenProcess, ResumeThread, TerminateProcess, UpdateProcThreadAttribute,
        WaitForSingleObject, CREATE_SUSPENDED, EXTENDED_STARTUPINFO_PRESENT,
        PROCESS_INFORMATION, PROCESS_TERMINATE, STARTUPINFOEXW,
    };

    const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
    const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;
    const SETTLE: Duration = Duration::from_secs(2);

    #[derive(Clone, Copy, PartialEq)]
    enum Shape {
        PpAfter(u64),
        OwnJobList,
        OwnSuspended(u64),
        BareKill,
    }

    #[derive(Clone, Copy)]
    enum KillMode {
        Terminate,
        CloseHandle,
    }

    fn wide(s: &str) -> Vec<u16> {
        OsString::from(s).encode_wide().chain(Some(0)).collect()
    }

    /// Every `unsafe` here is a plain Win32 call on handles this file created and still owns.
    fn make_job(kill_on_close: bool, extra: u32) -> HANDLE {
        // SAFETY: null attributes and name are documented as allowed.
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        assert!(!job.is_null(), "CreateJobObjectW failed");
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        if kill_on_close {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        }
        info.BasicLimitInformation.LimitFlags |= extra;
        // SAFETY: `info` is a live, correctly sized JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
        let ok = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of_val(&info) as u32,
            )
        };
        assert!(ok != 0, "SetInformationJobObject failed");
        job
    }

    fn active_processes(job: HANDLE) -> u32 {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: `info` is live and sized for the requested class.
        unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of_val(&info) as u32,
                std::ptr::null_mut(),
            )
        };
        info.ActiveProcesses
    }

    /// LimitFlags of the job THIS process already lives in, if any (null job = own job).
    fn surrounding_job_flags() -> Option<u32> {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: a null job handle queries the caller's own job; `info` is live and sized.
        let ok = unsafe {
            QueryInformationJobObject(
                std::ptr::null_mut(),
                JobObjectExtendedLimitInformation,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of_val(&info) as u32,
                std::ptr::null_mut(),
            )
        };
        (ok != 0).then_some(info.BasicLimitInformation.LimitFlags)
    }

    struct Pty {
        hpc: HPCON,
        in_w: HANDLE,
        out_r: HANDLE,
        drain: Option<std::thread::JoinHandle<()>>,
    }

    struct Handle(HANDLE);
    // SAFETY: a kernel handle value is just an integer-like token; Win32 allows cross-thread use.
    unsafe impl Send for Handle {}

    fn open_pty() -> Pty {
        let (mut in_r, mut in_w, mut out_r, mut out_w): (HANDLE, HANDLE, HANDLE, HANDLE) = (
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
        // SAFETY: out-pointers are live locals; default security, default buffer size.
        let ok = unsafe {
            CreatePipe(&mut in_r, &mut in_w, std::ptr::null(), 0) != 0
                && CreatePipe(&mut out_r, &mut out_w, std::ptr::null(), 0) != 0
        };
        assert!(ok, "CreatePipe failed");
        let mut hpc: HPCON = unsafe { std::mem::zeroed() };
        // SAFETY: valid pipe ends; `hpc` is a live out-pointer.
        let hr = unsafe {
            CreatePseudoConsole(COORD { X: 80, Y: 24 }, in_r, out_w, 0, &mut hpc)
        };
        assert!(hr == 0, "CreatePseudoConsole failed: {hr:#x}");
        // SAFETY: ConPTY duplicated what it needs; our copies of these ends are done.
        unsafe {
            CloseHandle(in_r);
            CloseHandle(out_w);
        }
        let h = Handle(out_r);
        let hw = Handle(in_w);
        let drain = std::thread::spawn(move || {
            let (h, hw) = (h, hw);
            let mut buf = [0u8; 4096];
            let mut read = 0u32;
            // SAFETY: `h.0` stays open until `close_pty` joins this thread.
            while unsafe {
                windows_sys::Win32::Storage::FileSystem::ReadFile(
                    h.0,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut read,
                    std::ptr::null_mut(),
                )
            } != 0
                && read > 0
            {
                if buf[..read as usize].windows(4).any(|w| w == b"[6n") {
                    let reply = b"[1;1R";
                    let mut wrote = 0u32;
                    // SAFETY: `hw.0` stays open until `close_pty` joins this thread.
                    unsafe {
                        windows_sys::Win32::Storage::FileSystem::WriteFile(
                            hw.0,
                            reply.as_ptr(),
                            reply.len() as u32,
                            &mut wrote,
                            std::ptr::null_mut(),
                        )
                    };
                }
            }
        });
        Pty { hpc, in_w, out_r, drain: Some(drain) }
    }

    fn close_pty(mut p: Pty) {
        // SAFETY: closing the pseudoconsole breaks the output pipe, which ends the drain thread.
        unsafe { ClosePseudoConsole(p.hpc) };
        if let Some(d) = p.drain.take() {
            let _ = d.join();
        }
        // SAFETY: both handles were created by `open_pty` and not closed yet.
        unsafe {
            CloseHandle(p.in_w);
            CloseHandle(p.out_r);
        }
    }

    struct Child {
        proc: HANDLE,
        thread: HANDLE,
    }

    /// CreateProcessW into `pty`, optionally with a job list and/or suspended.
    fn create_in_pty(pty: &Pty, cmdline: &str, job: Option<HANDLE>, suspended: bool) -> Child {
        let count = if job.is_some() { 2 } else { 1 };
        let mut bytes = 0usize;
        // SAFETY: the sizing call with a null list is the documented protocol.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut bytes) };
        let mut store = vec![0usize; bytes.div_ceil(std::mem::size_of::<usize>())];
        let list = store.as_mut_ptr() as *mut c_void;
        // SAFETY: `store` is at least `bytes` long and pointer-aligned.
        let ok = unsafe { InitializeProcThreadAttributeList(list, count, 0, &mut bytes) };
        assert!(ok != 0, "InitializeProcThreadAttributeList failed");
        // SAFETY: lpValue for PSEUDOCONSOLE is the HPCON itself, size = size_of::<HPCON>().
        let ok = unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                pty.hpc as *const c_void,
                std::mem::size_of::<HPCON>(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(ok != 0, "UpdateProcThreadAttribute(pty) failed");
        let jobs = [job.unwrap_or(std::ptr::null_mut())];
        if job.is_some() {
            // SAFETY: lpValue is an array of job handles that outlives CreateProcessW.
            let ok = unsafe {
                UpdateProcThreadAttribute(
                    list,
                    0,
                    PROC_THREAD_ATTRIBUTE_JOB_LIST,
                    jobs.as_ptr() as *const c_void,
                    std::mem::size_of_val(&jobs),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                )
            };
            assert!(ok != 0, "UpdateProcThreadAttribute(job list) failed: {}", std::io::Error::last_os_error());
        }
        let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        si.lpAttributeList = list;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let mut cmd = wide(cmdline);
        let flags = EXTENDED_STARTUPINFO_PRESENT | if suspended { CREATE_SUSPENDED } else { 0 };
        // SAFETY: all pointers are live for the call; bInheritHandles = 0 per ConPTY guidance.
        let ok = unsafe {
            CreateProcessW(
                std::ptr::null(),
                cmd.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                flags,
                std::ptr::null(),
                std::ptr::null(),
                &si.StartupInfo,
                &mut pi,
            )
        };
        let err = std::io::Error::last_os_error();
        // SAFETY: list was initialised above.
        unsafe { DeleteProcThreadAttributeList(list) };
        assert!(ok != 0, "CreateProcessW failed: {err}");
        Child { proc: pi.hProcess, thread: pi.hThread }
    }

    fn marker_pids(sys: &mut System, marker: &str) -> Vec<(u32, String)> {
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
        );
        sys.processes()
            .iter()
            .filter(|(_, p)| p.cmd().iter().any(|a| a.to_string_lossy() == marker))
            .map(|(pid, _)| (pid.as_u32(), marker.to_string()))
            .collect()
    }

    fn kill_pid(pid: u32) {
        // SAFETY: pid was observed carrying this cycle's unique marker moments ago.
        let h = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if !h.is_null() {
            // SAFETY: valid handle just opened.
            unsafe {
                TerminateProcess(h, 1);
                CloseHandle(h);
            }
        }
    }

    struct Cycle {
        pre: usize,
        survivors: usize,
        job_active_after: Option<u32>,
    }

    fn one_cycle(
        exe: &str,
        shape: Shape,
        kill: KillMode,
        marker: &str,
        delay_ms: u64,
        sys: &mut System,
    ) -> Cycle {
        let cmdline = format!("\"{exe}\" forker {marker} 3");
        let job = (shape != Shape::BareKill).then(|| make_job(true, 0));
        let mut pty_opt = None;
        let mut pp_keep: Option<Box<dyn std::any::Any>> = None;
        let child_proc: HANDLE;
        match shape {
            Shape::PpAfter(gap) => {
                use portable_pty::{native_pty_system, CommandBuilder, PtySize};
                let pair = native_pty_system()
                    .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
                    .expect("openpty");
                let mut cb = CommandBuilder::new(exe);
                cb.args(["forker", marker, "3"]);
                let child = pair.slave.spawn_command(cb).expect("pp spawn");
                let mut reader = pair.master.try_clone_reader().expect("reader");
                let mut writer = pair.master.take_writer().expect("writer");
                std::thread::spawn(move || {
                    let mut b = [0u8; 4096];
                    while let Ok(n) = reader.read(&mut b) {
                        if n == 0 {
                            break;
                        }
                        if b[..n].windows(4).any(|w| w == b"[6n") {
                            let _ = writer.write_all(b"[1;1R");
                        }
                    }
                });
                if gap > 0 {
                    std::thread::sleep(Duration::from_millis(gap));
                }
                let h = child.as_raw_handle().expect("raw handle");
                // SAFETY: valid job and process handles.
                let ok = unsafe { AssignProcessToJobObject(job.unwrap(), h as HANDLE) };
                assert!(ok != 0, "assign failed");
                child_proc = h as HANDLE;
                pp_keep = Some(Box::new((pair, child)));
            }
            Shape::OwnJobList => {
                let pty = open_pty();
                let c = create_in_pty(&pty, &cmdline, job, false);
                // SAFETY: thread handle is not needed.
                unsafe { CloseHandle(c.thread) };
                child_proc = c.proc;
                pty_opt = Some(pty);
            }
            Shape::OwnSuspended(gap) => {
                let pty = open_pty();
                let c = create_in_pty(&pty, &cmdline, None, true);
                if gap > 0 {
                    std::thread::sleep(Duration::from_millis(gap));
                }
                // SAFETY: valid handles; the main thread is still suspended.
                unsafe {
                    assert!(AssignProcessToJobObject(job.unwrap(), c.proc) != 0, "assign failed");
                    assert!(ResumeThread(c.thread) != u32::MAX, "resume failed");
                    CloseHandle(c.thread);
                }
                child_proc = c.proc;
                pty_opt = Some(pty);
            }
            Shape::BareKill => {
                let pty = open_pty();
                let c = create_in_pty(&pty, &cmdline, None, false);
                // SAFETY: thread handle is not needed.
                unsafe { CloseHandle(c.thread) };
                child_proc = c.proc;
                pty_opt = Some(pty);
            }
        }

        std::thread::sleep(Duration::from_millis(delay_ms));
        let pre = marker_pids(sys, marker).len();

        let mut job_active_after = None;
        match (shape, job) {
            (Shape::BareKill, _) => {
                // SAFETY: valid process handle.
                unsafe { TerminateProcess(child_proc, 1) };
            }
            (_, Some(j)) => match kill {
                KillMode::Terminate => {
                    // SAFETY: valid job handle.
                    unsafe { TerminateJobObject(j, 1) };
                    let t = Instant::now();
                    while active_processes(j) > 0 && t.elapsed() < SETTLE {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    job_active_after = Some(active_processes(j));
                }
                KillMode::CloseHandle => {
                    // SAFETY: closing the last handle triggers KILL_ON_JOB_CLOSE.
                    unsafe { CloseHandle(j) };
                }
            },
            _ => unreachable!(),
        }
        // SAFETY: valid process handle; bounded wait for the root to be reaped.
        unsafe { WaitForSingleObject(child_proc, 2000) };

        let t = Instant::now();
        let mut left = marker_pids(sys, marker);
        while !left.is_empty() && t.elapsed() < SETTLE {
            std::thread::sleep(Duration::from_millis(50));
            left = marker_pids(sys, marker);
        }
        let survivors = left.len();
        for (pid, _) in &left {
            kill_pid(*pid);
        }
        if let (Some(j), KillMode::Terminate) = (job, kill) {
            // SAFETY: still our handle in Terminate mode.
            unsafe { CloseHandle(j) };
        }
        if let Some(p) = pty_opt {
            close_pty(p);
            // SAFETY: our own process handle from CreateProcessW.
            unsafe { CloseHandle(child_proc) };
        }
        drop(pp_keep);
        Cycle { pre, survivors, job_active_after }
    }

    fn forker(marker: &str, depth: u32) {
        let exe = std::env::current_exe().expect("exe");
        if depth == 0 {
            std::thread::sleep(Duration::from_secs(60));
            return;
        }
        let kids: Vec<_> = (0..3)
            .filter_map(|_| {
                Command::new(&exe)
                    .args(["forker", marker, &(depth - 1).to_string()])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .ok()
            })
            .collect();
        std::thread::sleep(Duration::from_secs(60));
        drop(kids);
    }

    fn parse_shape(s: &str) -> Shape {
        match s {
            "pp-after" => Shape::PpAfter(0),
            "pp-after-wide" => Shape::PpAfter(100),
            "own-joblist" => Shape::OwnJobList,
            "own-suspended" => Shape::OwnSuspended(0),
            "own-susp-wide" => Shape::OwnSuspended(100),
            "bare-kill" => Shape::BareKill,
            other => panic!("unknown shape {other}"),
        }
    }

    fn proof(shapes: &[String], cycles: usize, log: &str) {
        let exe = std::env::current_exe().expect("exe").to_string_lossy().into_owned();
        let run = std::process::id();
        let mut out = std::fs::File::create(log).expect("log");
        let mut say = |s: String| {
            println!("{s}");
            let _ = writeln!(out, "{s}");
        };
        match surrounding_job_flags() {
            Some(f) => say(format!(
                "surrounding job: yes limit_flags={f:#x} breakaway_ok={} silent_breakaway_ok={} kill_on_close={}",
                f & JOB_OBJECT_LIMIT_BREAKAWAY_OK != 0,
                f & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK != 0,
                f & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE != 0
            )),
            None => say("surrounding job: none".into()),
        }
        let delays = [0u64, 25, 75, 150];
        let mut sys = System::new();
        for name in shapes {
            let shape = parse_shape(name);
            let (mut with_surv, mut total_surv, mut pre_total, mut forked) = (0, 0, 0, 0);
            for n in 0..cycles {
                let kill = if n % 2 == 0 { KillMode::Terminate } else { KillMode::CloseHandle };
                let delay = delays[n % delays.len()];
                let marker = format!("m{run}_{name}_{n}");
                let c = one_cycle(&exe, shape, kill, &marker, delay, &mut sys);
                if c.pre > 1 {
                    forked += 1;
                }
                if c.survivors > 0 {
                    with_surv += 1;
                }
                total_surv += c.survivors;
                pre_total += c.pre;
                say(format!(
                    "cycle shape={name} n={n} kill={} delay_ms={delay} pre_kill_marked={} survivors={} job_active_after={:?}",
                    if matches!(kill, KillMode::Terminate) { "terminate" } else { "close-handle" },
                    c.pre,
                    c.survivors,
                    c.job_active_after
                ));
            }
            say(format!(
                "SUMMARY shape={name} cycles={cycles} cycles_where_forker_had_grandchildren_pre_kill={forked} total_marked_pre_kill={pre_total} cycles_with_survivors={with_surv} total_survivors={total_surv}"
            ));
        }
    }

    /// Re-run `proof` inside an outer job that carries BREAKAWAY_OK|SILENT_BREAKAWAY_OK (the libuv shape).
    fn outer(rest: &[String]) {
        let exe = std::env::current_exe().expect("exe").to_string_lossy().into_owned();
        let job = make_job(true, JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK);
        let cmdline = format!("\"{exe}\" proof {}", rest.join(" "));
        let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let mut cmd = wide(&cmdline);
        // SAFETY: live pointers; suspended so we can join the outer job before it runs.
        let ok = unsafe {
            CreateProcessW(
                std::ptr::null(),
                cmd.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                CREATE_SUSPENDED,
                std::ptr::null(),
                std::ptr::null(),
                &si.StartupInfo,
                &mut pi,
            )
        };
        assert!(ok != 0, "outer CreateProcessW failed");
        // SAFETY: valid handles from CreateProcessW.
        unsafe {
            assert!(AssignProcessToJobObject(job, pi.hProcess) != 0);
            ResumeThread(pi.hThread);
            CloseHandle(pi.hThread);
            WaitForSingleObject(pi.hProcess, u32::MAX);
            CloseHandle(pi.hProcess);
            CloseHandle(job);
        }
    }

    pub fn run() {
        let args: Vec<String> = std::env::args().collect();
        match args.get(1).map(String::as_str) {
            Some("forker") => forker(&args[2], args[3].parse().unwrap_or(0)),
            Some("proof") => proof(
                &args[4..],
                args[2].parse().expect("cycles"),
                &args[3],
            ),
            Some("outer") => outer(&args[2..]),
            _ => eprintln!("usage: proof <cycles> <log> <shape>... | outer <cycles> <log> <shape>..."),
        }
    }
}
