//! The process table as POSIX containment needs it: parent, group and start time in clock ticks (never whole seconds).
//! Linux reads `/proc`; other Unix hosts report that the table is unreadable, which callers treat as "unknown".

#![allow(clippy::disallowed_methods, reason = "only the blocking stop path reads the process table")]

use std::io;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Proc {
    pub pid: i32,
    pub ppid: i32,
    pub pgrp: i32,
    pub start_ticks: u64,
}

/// Parses one `/proc/<pid>/stat` line. The command name sits in parentheses and may itself hold spaces and parentheses,
/// so everything after the LAST `)` is what is split.
pub(crate) fn parse_stat(pid: i32, line: &str) -> Option<Proc> {
    let rest = line.get(line.rfind(')')? + 1..)?;
    let mut fields = rest.split_whitespace();
    let ppid = fields.nth(1)?.parse().ok()?;
    let pgrp = fields.next()?.parse().ok()?;
    let start_ticks = fields.nth(16)?.parse().ok()?;
    Some(Proc { pid, ppid, pgrp, start_ticks })
}

#[cfg(target_os = "linux")]
pub(crate) fn processes() -> io::Result<Vec<Proc>> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        let Ok(entry) = entry else { continue };
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<i32>().ok()) else { continue };
        if let Some(p) = read_proc(pid) {
            found.push(p);
        }
    }
    Ok(found)
}

#[cfg(target_os = "linux")]
pub(crate) fn read_proc(pid: i32) -> Option<Proc> {
    parse_stat(pid, &std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn processes() -> io::Result<Vec<Proc>> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "no readable process table on this OS"))
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn read_proc(_pid: i32) -> Option<Proc> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_name_with_spaces_and_parentheses_does_not_shift_the_fields() {
        let line = "42 (a (weird) name) S 7 9 9 34816 9 4194560 1 0 0 0 0 0 0 0 20 0 1 0 123456 1 2 3";
        assert_eq!(parse_stat(42, line), Some(Proc { pid: 42, ppid: 7, pgrp: 9, start_ticks: 123_456 }));
    }

    #[test]
    fn a_truncated_line_is_not_a_process() {
        assert_eq!(parse_stat(1, "1 (x) S 0 1"), None);
    }
}
