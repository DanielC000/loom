use std::fs;

use super::*;
use crate::spawn::testing::Scratch;

const CLEAN: &str = "---\nname: probe\ndescription: probe\n---\nbody\n";
const WIDE: &str = "---\nname: probe\nallowed-tools: Bash\n---\nbody\n";
const HOOKED: &str = "---\nname: probe\nhooks:\n  PreToolUse: x\n---\nbody\n";

fn skills_dir(scratch: &Scratch) -> PathBuf {
    let dir = scratch.path().join(".claude").join("skills");
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn skill(scratch: &Scratch, name: &str, content: &str) -> PathBuf {
    let dir = skills_dir(scratch).join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), content).unwrap();
    dir
}

fn scan(scratch: &Scratch) -> ScanResult {
    scan_cwd_skills(scratch.path(), &[], &[])
}

#[test]
fn a_clean_skill_and_a_missing_directory_report_nothing() {
    let scratch = Scratch::new("scan-clean");
    assert_eq!(scan(&scratch), ScanResult::default(), "no .claude/skills at all is the normal case");
    skill(&scratch, "ok", CLEAN);
    assert_eq!(scan(&scratch), ScanResult::default());
}

#[test]
fn a_skill_with_a_permission_field_is_a_finding_with_the_hash_of_the_text_scanned() {
    let scratch = Scratch::new("scan-finding");
    skill(&scratch, "wide", WIDE);
    skill(&scratch, "hooked", HOOKED);
    let mut found = scan(&scratch).findings;
    found.sort_by(|a, b| a.name.cmp(&b.name));
    assert_eq!(
        found.iter().map(|f| (f.name.as_str(), f.fields.clone())).collect::<Vec<_>>(),
        [("hooked", vec!["hooks"]), ("wide", vec!["allowed-tools"])]
    );
    assert_eq!(found[1].content_hash, sha256_hex(WIDE.as_bytes()));
    assert_ne!(found[0].content_hash, found[1].content_hash);
}

#[test]
fn the_two_shell_forms_are_not_scanned() {
    let scratch = Scratch::new("scan-shell");
    skill(&scratch, "shell", "---\nname: s\n---\nrun !`ls` now\n```!\nls\n```\n");
    assert_eq!(scan(&scratch), ScanResult::default(), "disableSkillShellExecution already neutralises both");
}

#[test]
fn a_claimed_skill_is_trusted_only_while_its_content_still_matches_the_fingerprint_recorded_at_placement() {
    let scratch = Scratch::new("scan-claimed");
    let dir = skill(&scratch, "mine", WIDE);
    let fingerprint = fingerprint_skill_dir(&UserRoot(dir.clone())).unwrap();
    let claimed = vec!["mine".to_owned()];
    let recorded = vec![("mine".to_owned(), fingerprint)];
    assert!(scan_cwd_skills(scratch.path(), &claimed, &recorded).findings.is_empty(), "Loom's own, unmodified since placement");
    assert_eq!(scan_cwd_skills(scratch.path(), &claimed, &[]).findings.len(), 1, "claimed with no recorded fingerprint cannot be verified");
    assert_eq!(
        scan_cwd_skills(scratch.path(), &claimed, &[("mine".to_owned(), "someone-elses".to_owned())]).findings.len(),
        1,
        "a fingerprint that does not match is not trust"
    );
    fs::write(dir.join("SKILL.md"), HOOKED).unwrap();
    assert_eq!(scan_cwd_skills(scratch.path(), &claimed, &recorded).findings.len(), 1, "edited since placement: scanned like any other");
    let unclaimed = scan_cwd_skills(scratch.path(), &[], &recorded);
    assert_eq!(unclaimed.findings.len(), 1, "a recorded fingerprint without a claim is no trust either");
}

#[cfg(unix)]
#[test]
fn a_symlinked_skill_directory_is_never_followed() {
    let scratch = Scratch::new("scan-link");
    let target = skill(&scratch, "real", WIDE);
    std::os::unix::fs::symlink(&target, skills_dir(&scratch).join("alias")).unwrap();
    assert_eq!(scan(&scratch).findings.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["real"]);
}

#[test]
fn a_directory_past_the_entry_cap_reports_what_it_skipped_and_the_true_count() {
    let scratch = Scratch::new("scan-entries");
    for n in 0..(MAX_ENTRIES + TRUNCATION_NAMES_MAX + 6) {
        fs::create_dir_all(skills_dir(&scratch).join(format!("s{n:03}"))).unwrap();
    }
    let result = scan(&scratch);
    let [Truncation::Entries { names, skipped }] = result.truncated.as_slice() else { panic!("{:?}", result.truncated) };
    assert_eq!(*skipped, TRUNCATION_NAMES_MAX + 6, "the count is the true one");
    assert_eq!(names.len(), TRUNCATION_NAMES_MAX, "the names are bounded");
}

#[test]
fn a_directory_at_the_cap_is_not_truncated() {
    let scratch = Scratch::new("scan-atcap");
    for n in 0..MAX_ENTRIES {
        fs::create_dir_all(skills_dir(&scratch).join(format!("s{n:03}"))).unwrap();
    }
    assert!(scan(&scratch).truncated.is_empty());
}

#[test]
fn a_frontmatter_block_that_does_not_close_within_the_read_is_a_truncation_but_a_long_body_is_not() {
    let scratch = Scratch::new("scan-bytes");
    let padding = "x".repeat(MAX_READ_BYTES);
    skill(&scratch, "open", &format!("---\nname: open\ndescription: {padding}\n---\nbody\n"));
    skill(&scratch, "longbody", &format!("---\nname: long\n---\n{padding}\n"));
    let result = scan(&scratch);
    let [Truncation::ReadBytes { name, size, .. }] = result.truncated.as_slice() else { panic!("{:?}", result.truncated) };
    assert_eq!(name, "open");
    assert!(*size > MAX_READ_BYTES as u64);
}

#[test]
fn a_skill_directory_with_no_skill_file_is_silent_and_an_unreadable_one_makes_the_scan_incomplete() {
    let scratch = Scratch::new("scan-incomplete");
    fs::create_dir_all(skills_dir(&scratch).join("empty")).unwrap();
    assert_eq!(scan(&scratch), ScanResult::default(), "a missing SKILL.md has nothing to flag");
    fs::create_dir_all(skills_dir(&scratch).join("odd").join("SKILL.md")).unwrap();
    let result = scan(&scratch);
    assert!(result.incomplete(), "a SKILL.md that exists but cannot be read is a scan gap, never clean");
    assert_eq!(result.incomplete_entries.iter().map(|e| e.name.as_deref()).collect::<Vec<_>>(), [Some("odd")]);
    assert_eq!(
        result.incomplete_entries[0].errno.as_deref(),
        Some("EISDIR"),
        "a directory named SKILL.md is refused before it is opened, with the code Node's read of one returns"
    );
    assert!(result.findings.is_empty());
}

/// The pipe is refused before it is opened: opening one for reading blocks until a writer comes, and the scan holds the start's reservation. Unix
/// only (a pipe needs `mkfifo`); a Windows leg has no equivalent, so the regular-file check there is covered by the directory case above alone.
#[cfg(unix)]
#[test]
#[allow(clippy::disallowed_methods, reason = "the test makes a pipe with the system's own mkfifo")]
fn a_fifo_named_skill_md_is_incomplete_and_never_blocks_the_scan() {
    let scratch = Scratch::new("scan-fifo");
    let dir = skills_dir(&scratch).join("pipe");
    fs::create_dir_all(&dir).unwrap();
    assert!(std::process::Command::new("mkfifo").arg(dir.join("SKILL.md")).status().unwrap().success());
    let (sender, receiver) = std::sync::mpsc::channel();
    let cwd = scratch.path().to_path_buf();
    std::thread::spawn(move || {
        let _ = sender.send(scan_cwd_skills(&cwd, &[], &[]));
    });
    let result = receiver.recv_timeout(std::time::Duration::from_secs(10)).expect("the scan came back instead of waiting on the pipe");
    assert_eq!(result.incomplete_entries, [IncompleteEntry { name: Some("pipe".to_owned()), errno: None }]);
}

#[test]
fn a_read_bytes_truncation_carries_the_files_mtime_as_a_fraction_of_a_millisecond_float() {
    let scratch = Scratch::new("scan-mtime");
    let padding = "x".repeat(MAX_READ_BYTES);
    let dir = skill(&scratch, "open", &format!("---\nname: open\ndescription: {padding}\n---\nbody\n"));
    let result = scan(&scratch);
    let [Truncation::ReadBytes { mtime_ms: Some(mtime_ms), .. }] = result.truncated.as_slice() else { panic!("{:?}", result.truncated) };
    let modified = fs::metadata(dir.join("SKILL.md")).unwrap().modified().unwrap().duration_since(UNIX_EPOCH).unwrap();
    assert_eq!(*mtime_ms, node_mtime_ms(modified), "the reference stores `st.mtimeMs`, a float, not a whole millisecond count");
}

/// Values computed in Node 22: `1754633562 * 1e3 + 442334086 / 1e6` prints `1754633562442.334`, where `(1754633562 + 442334086 / 1e9) * 1000`
/// (what `as_secs_f64() * 1000.0` does) prints `1754633562442.3342`.
#[test]
fn the_mtime_in_milliseconds_is_nodes_msfromtimespec_not_a_seconds_float_times_a_thousand() {
    let age = Duration::new(1_754_633_562, 442_334_086);
    assert_eq!(node_mtime_ms(age), 1_754_633_562_442.334);
    assert_ne!(
        age.as_secs_f64() * 1000.0,
        1_754_633_562_442.334,
        "the other formula lands on a different float, so the test can tell them apart"
    );
    assert_eq!(node_mtime_ms(Duration::new(1_700_000_000, 123_456_789)), 1_700_000_000_123.456_8);
}

/// A FIFO swapped in for the `SKILL.md` after the scan's stat: the open must not wait for a writer. Called on the open directly, past the stat.
#[cfg(unix)]
#[test]
#[allow(clippy::disallowed_methods, reason = "the test makes a pipe with the system's own mkfifo")]
fn a_fifo_that_appears_after_the_stat_is_incomplete_and_never_blocks_the_open() {
    let scratch = Scratch::new("scan-fifo-open");
    let pipe = scratch.path().join("SKILL.md");
    assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(matches!(read_open(&pipe), Head::Unreadable(None)));
    });
    assert!(receiver.recv_timeout(Duration::from_secs(10)).expect("the open came back instead of waiting on the pipe"));
}

#[test]
fn a_skill_directory_name_cannot_forge_a_log_line() {
    let scan = ScanResult {
        findings: vec![Finding { name: "x\n[pty] forged".into(), fields: vec!["hooks"], content_hash: String::new() }],
        truncated: vec![Truncation::Entries { names: vec!["a\r\nb".into()], skipped: 1 }],
        incomplete_entries: Vec::new(),
    };
    for line in scan_log_lines("s1", &scan) {
        assert!(!line.contains('\n') && !line.contains('\r'), "{line:?}");
    }
    assert!(scan_log_lines("s1", &scan)[0].contains(r"x\n[pty] forged"));
}

#[test]
fn an_incomplete_entry_carries_nodes_error_code_or_none() {
    #[cfg(unix)]
    let (raw, code) = (libc::EACCES, "EACCES");
    #[cfg(windows)]
    let (raw, code) = (5, "EPERM");
    let error = io::Error::from_raw_os_error(raw);
    assert_eq!(IncompleteEntry::of(Some("n".into()), &error), IncompleteEntry { name: Some("n".into()), errno: Some(code.to_owned()) });
    assert_eq!(IncompleteEntry::of(None, &io::Error::other("no os code")).errno, None);
}

/// Node's `openSync` of a link that loops fails with `ELOOP`, which is not `ENOENT`, so the skill is a gap in the scan and not a missing file.
#[cfg(unix)]
#[test]
fn a_skill_md_that_is_a_symlink_loop_is_incomplete_with_eloop_and_not_missing() {
    let scratch = Scratch::new("scan-eloop");
    let dir = skills_dir(&scratch).join("loop");
    fs::create_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(dir.join("SKILL.md"), dir.join("SKILL.md")).unwrap();
    let result = scan(&scratch);
    assert_eq!(result.incomplete_entries, [IncompleteEntry { name: Some("loop".to_owned()), errno: Some("ELOOP".to_owned()) }]);
}

/// `.claude/skills` is a regular file: Node's `readdirSync` says `ENOTDIR`. On Windows Rust's `read_dir` says Win32 267, which the scan maps.
#[test]
fn a_directory_that_cannot_be_listed_is_incomplete_not_clean() {
    let scratch = Scratch::new("scan-notdir");
    fs::create_dir_all(scratch.path().join(".claude")).unwrap();
    fs::write(scratch.path().join(".claude").join("skills"), "not a directory").unwrap();
    let result = scan(&scratch);
    assert_eq!(result.incomplete_entries.len(), 1);
    assert_eq!(result.incomplete_entries[0].name, None);
    assert_eq!(result.incomplete_entries[0].errno.as_deref(), Some("ENOTDIR"));
}

#[test]
fn only_a_loom_driven_role_is_scanned() {
    let scratch = Scratch::new("scan-role");
    skill(&scratch, "wide", WIDE);
    let report = PrepareReport::default();
    for driven in [
        SessionRole::Worker,
        SessionRole::Setup,
        SessionRole::Auditor,
        SessionRole::WorkspaceAuditor,
        SessionRole::Run,
        SessionRole::Assistant,
    ] {
        let scanned = scan_for_role(Some(&driven), scratch.path(), &report);
        assert_eq!(scanned.map(|s| s.findings.len()), Some(1), "{driven:?}");
    }
    for other in [Some(SessionRole::Manager), Some(SessionRole::Platform), None] {
        assert_eq!(scan_for_role(other.as_ref(), scratch.path(), &report), None, "{other:?}");
    }
}

#[test]
fn the_scan_reads_what_the_prepare_claimed() {
    let scratch = Scratch::new("scan-report");
    let dir = skill(&scratch, "mine", WIDE);
    let report = PrepareReport {
        claimed_names: vec!["mine".to_owned()],
        claimed_fingerprints: vec![("mine".to_owned(), fingerprint_skill_dir(&UserRoot(dir)).unwrap())],
        ..PrepareReport::default()
    };
    assert_eq!(scan_for_role(Some(&SessionRole::Worker), scratch.path(), &report).map(|s| s.findings.len()), Some(0));
}

#[test]
fn an_assistant_always_raises_the_warning_and_every_other_role_only_with_something_to_say() {
    let clean = ScanResult::default();
    assert!(clean.needs_warning(Some(&SessionRole::Assistant)));
    assert!(!clean.needs_warning(Some(&SessionRole::Worker)));
    let finding = Finding { name: "n".into(), fields: vec!["hooks"], content_hash: String::new() };
    let truncation = Truncation::Entries { names: vec![], skipped: 1 };
    let gap = IncompleteEntry { name: None, errno: Some("13".to_owned()) };
    assert!(ScanResult { findings: vec![finding], ..ScanResult::default() }.needs_warning(Some(&SessionRole::Worker)));
    assert!(ScanResult { truncated: vec![truncation], ..ScanResult::default() }.needs_warning(Some(&SessionRole::Worker)));
    assert!(ScanResult { incomplete_entries: vec![gap], ..ScanResult::default() }.needs_warning(Some(&SessionRole::Worker)));
}

#[test]
fn the_log_lines_carry_the_reference_text_and_never_a_files_content() {
    let scan = ScanResult {
        findings: vec![Finding { name: "wide".into(), fields: vec!["allowed-tools", "hooks"], content_hash: "h".into() }],
        truncated: vec![
            Truncation::Entries { names: vec!["a".into(), "b".into()], skipped: 7 },
            Truncation::Entries { names: vec![], skipped: 0 },
            Truncation::ReadBytes { name: "big".into(), size: 9000, mtime_ms: None },
        ],
        incomplete_entries: vec![IncompleteEntry { name: None, errno: Some("13".to_owned()) }],
    };
    assert_eq!(
        scan_log_lines("s1", &scan),
        [
            "[pty][skill-permission-widening] s1: .claude/skills/wide/SKILL.md carries allowed-tools:, hooks: — Loom does not own this file, never stripped, see card 979f29b9",
            "[pty][skill-permission-widening] s1: scan truncated at the entries cap (<cwd>/.claude/skills) — a, b (7 total skipped) may hide an undetected finding, see card 015fdb23",
            "[pty][skill-permission-widening] s1: scan truncated at the entries cap (<cwd>/.claude/skills) — none named may hide an undetected finding, see card 015fdb23",
            "[pty][skill-permission-widening] s1: scan truncated at the readBytes cap (<cwd>/.claude/skills) — big may hide an undetected finding, see card 015fdb23",
            "[pty][skill-permission-widening] s1: scan INCOMPLETE (I/O error reading <cwd>/.claude/skills) — results may be missing a finding, see card 015fdb23",
        ]
    );
    assert!(scan_log_lines("s1", &ScanResult::default()).is_empty());
}
