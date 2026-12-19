//! ConPTY backend: every session gets its own Job Object, created before the child and named in the child's attribute list,
//! so no grandchild ever exists outside it (`docs/architecture.md` 6.2.1: neither `portable-pty` nor `process-wrap` can start a
//! ConPTY child inside a job). The job is the whole containment: `TerminateJobObject` is the sweep and its member list is the
//! survivor count, so nothing here ever matches a process by pid.

use std::ffi::{c_void, OsStr};
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};

use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Console::{ClosePseudoConsole, CreatePseudoConsole, COORD, HPCON};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, GetProcessId, InitializeProcThreadAttributeList,
    UpdateProcThreadAttribute, WaitForSingleObject, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
    PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

use crate::child::Containment;
use crate::cmdline::{windows_command_line, windows_env_block};
use crate::error::PtyError;
use crate::pump::{assemble, Io};
use crate::spec::{ExitInfo, SpawnSpec, KILLED_EXIT_CODE};
use crate::{PtyBackend, PtyChild};

const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;
const JOB: &str = "job-object";

#[derive(Debug, Default)]
pub struct ConPty;

impl ConPty {
    pub fn new() -> Self {
        ConPty
    }
}

impl PtyBackend for ConPty {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        spec.validate()?;
        let job = create_job()?;
        let (in_r, in_w) = pipe()?;
        let (out_r, out_w) = pipe()?;
        let hpc = Hpc::create(spec.cols, spec.rows, &in_r, &out_w)?;
        drop((in_r, out_w));
        let process = create(&spec, &job, &hpc)?;
        // SAFETY: `process` is a live process handle owned by this function.
        let pid = unsafe { GetProcessId(process.as_raw_handle()) };
        tracing::info!(pid, "pty session contained");
        let containment = JobContainment { job, _hpc: hpc, process, pid };
        let io = Io { reader: Box::new(File::from(out_r)), writer: Box::new(File::from(in_w)) };
        assemble(io, Box::new(containment), spec.stop)
    }
}

/// Field order is drop order: the job closes first (killing what is left), then the pseudoconsole, then the root's handle.
/// Holding that handle keeps the root's pid from being reused while the session lives.
struct JobContainment {
    job: OwnedHandle,
    _hpc: Hpc,
    process: OwnedHandle,
    pid: u32,
}

impl Containment for JobContainment {
    fn root_pid(&self) -> u32 {
        self.pid
    }

    fn wait_root(&self) -> ExitInfo {
        // SAFETY: the process handle is owned by `self` and open until drop.
        unsafe { WaitForSingleObject(self.process.as_raw_handle(), INFINITE) };
        let mut code = 0u32;
        // SAFETY: as above; `code` is a live out-pointer.
        unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) };
        ExitInfo { code }
    }

    fn members(&self) -> Result<Vec<u32>, PtyError> {
        Ok(job_pids(&self.job)?.into_iter().filter(|p| *p != self.pid).collect())
    }

    fn terminate_tree(&self) {
        // SAFETY: the job handle is owned by `self` and open until drop.
        if unsafe { TerminateJobObject(self.job.as_raw_handle(), KILLED_EXIT_CODE) } == 0 {
            tracing::warn!(error = %io::Error::last_os_error(), "TerminateJobObject failed");
        }
    }

    fn describe(&self) -> &'static str {
        JOB
    }
}

struct Hpc(HPCON);

// SAFETY: a pseudoconsole handle is a kernel object token; ClosePseudoConsole may run on any thread.
unsafe impl Send for Hpc {}
// SAFETY: the handle is only read to close it in `Drop`.
unsafe impl Sync for Hpc {}

impl Hpc {
    fn create(cols: u16, rows: u16, input: &OwnedHandle, output: &OwnedHandle) -> Result<Hpc, PtyError> {
        let clamp = |n: u16| i16::try_from(n).unwrap_or(i16::MAX);
        let size = COORD { X: clamp(cols), Y: clamp(rows) };
        // SAFETY: an all-zero HPCON is a valid out-parameter value; CreatePseudoConsole overwrites it.
        let mut hpc: HPCON = unsafe { std::mem::zeroed() };
        // SAFETY: both pipe ends are open and owned by the caller; `hpc` is a live out-pointer.
        let hr = unsafe { CreatePseudoConsole(size, input.as_raw_handle(), output.as_raw_handle(), 0, &mut hpc) };
        if hr != 0 {
            return Err(PtyError::Setup(format!("CreatePseudoConsole failed: {hr:#x}")));
        }
        Ok(Hpc(hpc))
    }
}

impl Drop for Hpc {
    fn drop(&mut self) {
        // SAFETY: `self.0` came from a successful CreatePseudoConsole and is closed exactly once, here.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

/// # Safety
/// `raw` must be a handle just returned by a successful Win32 call that nothing else owns or will close.
unsafe fn owned(raw: HANDLE) -> OwnedHandle {
    // SAFETY: the caller guarantees exclusive ownership of an open handle.
    unsafe { OwnedHandle::from_raw_handle(raw as RawHandle) }
}

fn create_job() -> Result<OwnedHandle, PtyError> {
    // SAFETY: null security attributes and name are allowed.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if raw.is_null() {
        return Err(PtyError::Containment(format!("CreateJobObjectW: {}", io::Error::last_os_error())));
    }
    // SAFETY: `raw` is the handle CreateJobObjectW just returned.
    let job = unsafe { owned(raw) };
    // SAFETY: an all-zero JOBOBJECT_EXTENDED_LIMIT_INFORMATION is a valid initial value.
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `info` is live and its size is passed with it; the job handle is open.
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast::<c_void>(),
            std::mem::size_of_val(&info) as u32,
        )
    };
    if ok == 0 {
        return Err(PtyError::Containment(format!("SetInformationJobObject: {}", io::Error::last_os_error())));
    }
    Ok(job)
}

const FIRST_PID_SLOTS: usize = 64;
const MAX_PID_SLOTS: usize = 1 << 20;

/// Every process id currently in the job, from the kernel's own membership list. An unreadable list is an error, never empty.
fn job_pids(job: &OwnedHandle) -> Result<Vec<u32>, PtyError> {
    let header = std::mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
    let list_offset = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
    let word = std::mem::size_of::<usize>();
    let mut slots = FIRST_PID_SLOTS;
    loop {
        let words = (header + slots * word).div_ceil(word);
        let mut buf = vec![0usize; words];
        // SAFETY: `buf` is pointer-aligned and exactly `words * word` bytes long, the size the kernel is told; the job handle is open.
        let ok = unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicProcessIdList,
                buf.as_mut_ptr().cast(),
                (words * word) as u32,
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            let base = buf.as_ptr().cast::<u8>();
            // SAFETY: on success the kernel filled a JOBOBJECT_BASIC_PROCESS_ID_LIST at the start of `buf`.
            let listed = unsafe { (*base.cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>()).NumberOfProcessIdsInList } as usize;
            let listed = listed.min(slots);
            // SAFETY: the list starts `list_offset` bytes into `buf`, derived from `buf`'s own pointer, and holds `listed`
            // pointer-sized ids the kernel wrote inside the buffer.
            let ids = unsafe { std::slice::from_raw_parts(base.add(list_offset).cast::<usize>(), listed) };
            return Ok(ids.iter().map(|id| *id as u32).collect());
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_MORE_DATA as i32) || slots >= MAX_PID_SLOTS {
            return Err(PtyError::Containment(format!("QueryInformationJobObject: {err}")));
        }
        slots *= 4;
    }
}

fn pipe() -> Result<(OwnedHandle, OwnedHandle), PtyError> {
    let (mut read, mut write): (HANDLE, HANDLE) = (std::ptr::null_mut(), std::ptr::null_mut());
    // SAFETY: both out-pointers are live locals; null attributes and a default size are allowed.
    let ok = unsafe { CreatePipe(&mut read, &mut write, std::ptr::null(), 0) };
    if ok == 0 {
        return Err(PtyError::Setup(format!("CreatePipe: {}", io::Error::last_os_error())));
    }
    // SAFETY: CreatePipe succeeded, so both handles are open and owned by nobody else.
    Ok(unsafe { (owned(read), owned(write)) })
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(Some(0)).collect()
}

/// Attribute list holding the pseudoconsole and the job list; freed on drop.
struct AttrList {
    store: Vec<usize>,
}

impl AttrList {
    fn new(count: u32) -> Result<AttrList, PtyError> {
        let mut bytes = 0usize;
        // SAFETY: the sizing call with a null list is the documented protocol; it fails by design and sets `bytes`.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut bytes) };
        let mut store = vec![0usize; bytes.div_ceil(std::mem::size_of::<usize>())];
        // SAFETY: `store` is at least `bytes` long and pointer-aligned.
        let ok = unsafe { InitializeProcThreadAttributeList(store.as_mut_ptr().cast(), count, 0, &mut bytes) };
        if ok == 0 {
            return Err(PtyError::Spawn(format!("InitializeProcThreadAttributeList: {}", io::Error::last_os_error())));
        }
        Ok(AttrList { store })
    }

    fn as_ptr(&mut self) -> *mut c_void {
        self.store.as_mut_ptr().cast()
    }

    /// # Safety
    /// `value` must point at `size` readable bytes that stay alive and unmoved until `CreateProcessW` has returned.
    unsafe fn set(&mut self, attribute: usize, value: *const c_void, size: usize) -> io::Result<()> {
        // SAFETY: the list is initialised; the caller guarantees `value`.
        let ok = unsafe { UpdateProcThreadAttribute(self.as_ptr(), 0, attribute, value, size, std::ptr::null_mut(), std::ptr::null()) };
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

impl Drop for AttrList {
    fn drop(&mut self) {
        // SAFETY: the list was initialised in `new` and is deleted exactly once, here.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

/// Starts the child inside `job` and on `hpc`, returning its process handle.
fn create(spec: &SpawnSpec, job: &OwnedHandle, hpc: &Hpc) -> Result<OwnedHandle, PtyError> {
    let spawn_err = |what: &str, e: io::Error| PtyError::Spawn(format!("{what}: {e}"));
    let mut attrs = AttrList::new(2)?;
    // SAFETY: `hpc.0` is a live pseudoconsole handle and outlives this function.
    unsafe { attrs.set(PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc.0 as *const c_void, std::mem::size_of::<HPCON>()) }
        .map_err(|e| spawn_err("pseudoconsole attribute", e))?;
    let jobs = [job.as_raw_handle()];
    // SAFETY: `jobs` is a live local array of one open job handle, alive until CreateProcessW returns below.
    unsafe { attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.as_ptr().cast(), std::mem::size_of_val(&jobs)) }
        .map_err(|e| spawn_err("job list attribute", e))?;

    debug_assert!(spec.program.has_root(), "the caller's contract: with a NULL application name a program without a root is searched for");
    let program = spec.program.to_str().ok_or_else(|| PtyError::Spawn("the program path is not valid Unicode".into()))?;
    let mut cmd = wide(OsStr::new(&windows_command_line(program, &spec.args)));
    let env = windows_env_block(&spec.env);
    let cwd = wide(spec.cwd.as_os_str());
    // SAFETY: an all-zero STARTUPINFOEXW is the documented starting value.
    let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    // Without these the child inherits the daemon's own redirected stdio and writes to its log instead of the pty.
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
    si.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
    si.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
    si.lpAttributeList = attrs.as_ptr();
    // SAFETY: an all-zero PROCESS_INFORMATION is a valid out-parameter value.
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: `cmd`, `env`, `cwd`, `si` and `attrs` outlive the call; `cmd` is writable as CreateProcessW requires; handles are not
    // inherited (bInheritHandles = 0), as ConPTY requires. The application name is NULL and the program is the command line's first
    // token, as node-pty does (decision 66761a5b): a `.cmd` or `.bat` then runs through `cmd.exe`, and a program path holding a space (quoted
    // as the first token) is still found. The caller's contract is a rooted program path (`resolve_claude_bin` returns one), asserted
    // above: a bare name would be searched for on PATH.
    let ok = unsafe {
        CreateProcessW(
            std::ptr::null(),
            cmd.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            env.as_ptr().cast(),
            cwd.as_ptr(),
            &si.StartupInfo,
            &mut pi,
        )
    };
    if ok == 0 {
        return Err(PtyError::Spawn(format!("CreateProcessW {:?}: {}", spec.program, io::Error::last_os_error())));
    }
    // SAFETY: CreateProcessW succeeded, so both handles are open and owned by nobody else; the thread handle is only closed.
    unsafe {
        drop(owned(pi.hThread));
        Ok(owned(pi.hProcess))
    }
}
