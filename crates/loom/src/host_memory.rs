//! The host's available memory, what a spawn-failure report names.
//!
//! The reference reads Node's `os.freemem()` (`pty/host.ts` 7549). libuv fills it from `MemAvailable` on Linux and from `ullAvailPhys` on Windows, so
//! the call that equals it on both is sysinfo's `available_memory()`; `free_memory()` would be Linux's `MemFree`, a smaller number.

use sysinfo::{MemoryRefreshKind, System};

/// Bytes of memory available for use. An unreadable `/proc/meminfo` on Linux gives `Some(0)`, as libuv's `uv_get_available_memory` gives 0; `None`
/// only when sysinfo cannot create its `System` at all (the report then says the memory is unknown, never 0 MB).
pub fn host_available_memory() -> Option<u64> {
    let mut system = System::new().ok()?;
    system.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    Some(system.available_memory())
}
