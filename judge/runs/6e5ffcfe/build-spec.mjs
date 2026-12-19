// Builds mutants.json: the crate-local mutants of card 6e5ffcfe (round B, session injection). Each `old` occurs exactly once in `file`.
// Ids continue round A's (sk01-sk58) from sk60; sk64 and sk90 are not here (see README). Run: node judge/runs/6e5ffcfe/build-spec.mjs
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const S = "crates/loom-skills/src/";
const inj = (id, name, file, old, neu, filter = "inject::") => ({ id, name, file: S + file, old, new: neu, crate: "loom-skills", filter });
const spec = [
  inj("sk60", "prune-strips-a-name-another-live-session-claims", "inject.rs", "if want.contains(stale) || other_claimed.contains(stale) {", "if want.contains(stale) {"),
  inj("sk61", "prune-ignores-the-recorded-fingerprint", "inject.rs", "            if !matches_recorded(current.as_deref(), recorded.as_deref(), || {\n                would_place_fingerprint(env, &trust, stale, args.obsidian_enabled)", "            if false && !matches_recorded(current.as_deref(), recorded.as_deref(), || {\n                would_place_fingerprint(env, &trust, stale, args.obsidian_enabled)"),
  inj("sk62", "a-legacy-claim-prunes-without-the-would-place-check", "inject.rs", "would_place_fingerprint(env, &trust, stale, args.obsidian_enabled)", "None"),
  inj("sk63", "worktree-dead-claim-delete-ignores-the-fingerprint", "inject/reclaim.rs", "        if !matches_recorded(fingerprint_skill_dir(&c.target_dir.join(stale)).as_deref(), Some(recorded), || None) {", "        if false && !matches_recorded(fingerprint_skill_dir(&c.target_dir.join(stale)).as_deref(), Some(recorded), || None) {"),
  inj("sk65", "shared-cwd-dead-claim-deleted-inline", "inject/reclaim.rs", "    for stale in c.dead_claimed {\n        let Some(recorded)", "    for stale in c.dead_claimed {\n        let _ = remove_tree(&c.skills.root, &as_refs(&c.skills.with(&[stale])));\n        let Some(recorded)"),
  inj("sk66", "a-stale-untracked-verdict-is-never-rechecked", "inject/reclaim.rs", "if entry.expires_at <= now || entry.fingerprint != current {", "if false || entry.fingerprint != current {"),
  inj("sk67", "a-negative-backoff-is-ignored", "inject/reclaim.rs", "if entry.negative && entry.fingerprint == current && entry.expires_at > now {", "if false {"),
  inj("sk68", "the-fail-closed-default-answers-untracked", "inject/env.rs", "_pathspec: &str) -> Option<Vec<String>> {\n        None\n    }", "_pathspec: &str) -> Option<Vec<String>> {\n        Some(Vec::new())\n    }"),
  inj("sk69", "the-repos-own-directory-is-overwritten", "inject.rs", "if exists && !claimed_by_me_or_other && !reclaimable_now.contains(name) && !side.readopted.contains(name) {", "if false {"),
  inj("sk70", "a-claimed-copy-is-overwritten-without-the-fingerprint-gate", "inject.rs", "if exists && (claimed_by_me_or_other || side.readopted.contains(name)) {", "if false {"),
  inj("sk71", "a-readopted-name-skips-the-fingerprint-gate", "inject.rs", "if exists && (claimed_by_me_or_other || side.readopted.contains(name)) {", "if exists && claimed_by_me_or_other {"),
  inj("sk72", "a-readopted-name-is-the-repos-own", "inject.rs", "!reclaimable_now.contains(name) && !side.readopted.contains(name) {", "!reclaimable_now.contains(name) {"),
  inj("sk73", "readopt-skips-the-expected-fingerprint-check", "inject/released.rs", "if fingerprint_skill_dir(&dest).as_deref() != Some(expected) {", "if false {"),
  inj("sk74", "readopt-ignores-the-tracked-check", "inject/released.rs", "        let tracked = self.tracked_state(&dest);", "        let tracked = Tracked::Untracked;"),
  inj("sk75", "readopt-never-marks-the-name-readopted", "inject/released.rs", "side.readopted.insert(name, Readopted { first_seen_at: env.clock.now_ms() as f64 });", "let _ = Readopted { first_seen_at: 0.0 };"),
  inj("sk76", "the-fingerprint-follows-a-link-child", "inject/fingerprint.rs", "let meta = entry.metadata().ok()?;", "let meta = fs::metadata(entry.path()).ok()?;"),
  inj("sk77", "the-fingerprint-follows-a-link-root", "inject/fingerprint.rs", "    if is_link_path(dir) {\n        return None;\n    }\n", ""),
  inj("sk78", "a-locked-role-trusts-an-agent-stamped-bundled-name", "inject/trust.rs", "(self.is_bundled(name) && self.provenance(name) != Some(Provenance::Agent))", "self.is_bundled(name)"),
  inj("sk79", "the-forced-doctrine-skill-bypasses-locked-role-trust", "inject.rs", "if !locked_role || trust.trusted_for_locked_role(doctrine) {", "if true {"),
  inj("sk80", "the-capability-gate-drops-the-worktree-requirement", "inject.rs", "Some((_, slug)) => worktree_cwd && args.granted_capabilities", "Some((_, slug)) => args.granted_capabilities"),
  inj("sk81", "the-escape-check-never-fires", "inject/target.rs", "escaped_ancestor(cwd, &[&claude_dir, &target_dir])", "escaped_ancestor(cwd, &[])"),
  inj("sk82", "the-per-skill-escape-check-never-fires", "inject/target.rs", "escaped_ancestor(cwd, &[dest]).is_some()", "false"),
  inj("sk83", "the-strip-withholds-nothing-up-front", "permission_guard.rs", "if frontmatter_unrecognized_syntax(content) || frontmatter_fence_unrecognized(content) {", "if false {", "permission_guard::"),
  inj("sk84", "a-strip-failure-delivers-the-skill", "inject/place.rs", "            false\n        }\n        Stripped::Rewritten(text)", "            true\n        }\n        Stripped::Rewritten(text)"),
  inj("sk85", "a-human-stamped-copy-is-stripped", "inject/place.rs", "if trust.provenance(name) == Some(Provenance::Human) {", "if false {"),
  inj("sk86", "last-placed-accumulates-instead-of-being-replaced", "inject.rs", "side.last_placed.insert(name, vec![fp.clone()]);", "let mut all = side.last_placed.get(name).cloned().unwrap_or_default();\n                all.push(fp.clone());\n                side.last_placed.insert(name, all);"),
  inj("sk87", "a-repeat-release-refreshes-its-first-seen-time", "inject/sidecar.rs", "if !self.released.contains(name) {", "if true {"),
  inj("sk88", "inject-does-not-take-the-store-lock", "inject.rs", "self.env.store.lock().run(|| self.inject_locked(args))", "self.inject_locked(args)"),
  inj("sk89", "readopt-does-not-take-the-store-lock", "inject/released.rs", "store.lock().run(|| self.readopt_locked(cwd, name, expected_fingerprint, obsidian_enabled, tracked))", "self.readopt_locked(cwd, name, expected_fingerprint, obsidian_enabled, tracked)"),
  inj("sk91", "a-panicking-liveness-check-prunes-the-entry", "inject.rs", "catch_unwind(AssertUnwindSafe(|| is_live(&sid))).unwrap_or(true)", "catch_unwind(AssertUnwindSafe(|| is_live(&sid))).unwrap_or(false)"),
  inj("sk92", "the-exclude-goes-to-the-private-git-dir", "inject/env.rs", "Ok(raw) => Some(resolve(&private, js_trim(&String::from_utf8_lossy(&raw)))),", "Ok(_) => Some(private),"),
  inj("sk93", "manifest-entries-are-not-validated", "inject/manifest.rs", "    is_valid_skill_name(n)\n}", "    let _ = is_valid_skill_name(n);\n    true\n}"),
  inj("sk94", "fingerprint-paths-sort-by-byte-order", "inject/fingerprint.rs", "out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));", "out.sort();"),
  inj("sk95", "a-transient-rename-failure-is-not-retried", "fs_guard.rs", "Err(e) if attempt < RENAME_RETRY_LIMIT && is_transient(&e) => {", "Err(e) if false => {", "fs_guard::"),
  inj("sk96", "append-text-follows-a-link", "fs_guard.rs", "    use std::io::Write;\n    let file = guarded(root, comps)?;", "    use std::io::Write;\n    let file = comps.iter().fold(root.path().to_path_buf(), |p, c| p.join(c));", "fs_guard::"),
  inj("sk97", "the-unique-atomic-write-follows-a-link", "fs_guard.rs", "    let file = guarded(root, comps)?;\n    if let Some(parent) = file.parent() {\n        fs::create_dir_all(parent)?;\n    }\n    let mut name: OsString", "    let file = comps.iter().fold(root.path().to_path_buf(), |p, c| p.join(c));\n    if let Some(parent) = file.parent() {\n        fs::create_dir_all(parent)?;\n    }\n    let mut name: OsString", "fs_guard::"),
  inj("sk98", "the-pending-age-bound-is-ignored", "inject/reclaim.rs", "if now_f - rec.first_seen_at > PENDING_MAX_AGE_MS {", "if false {"),
  { id: "sk99", name: "the-locked-role-test-drops-setup", file: "crates/loom-contract/src/profile/agent_guard.rs", old: 'role != "manager" && role != "worker"', new: 'role != "manager" && role != "worker" && role != "setup"', crate: "loom-skills", filter: "inject::tests::the_locked_roles" },
  inj("sk100", "the-worktrees-directory-itself-is-a-worktree-cwd", "inject/target.rs", "dir.len() > base.len() && dir.starts_with(&base)", "dir.starts_with(&base)"),
  inj("sk101", "the-no-repo-reclaim-ignores-the-want-gate", "inject/reclaim.rs", "innermost_git_repo_root(&target) else {\n            if wanted {", "innermost_git_repo_root(&target) else {\n            if true {"),
  inj("sk102", "a-cached-verdict-is-consumed-by-a-call-that-does-not-want-the-name", "inject/reclaim.rs", "} else if wanted {", "} else if true {"),
  inj("sk103", "a-re-placed-name-keeps-its-released-record", "inject.rs", "side.clear_released(name, cwd, \"re-placed by a live session\");", "let _ = cwd;"),
  inj("sk104", "a-pruned-name-keeps-its-released-record", "inject.rs", "side.clear_released(stale, cwd, \"pruned after its content matched Loom's last placement again\");", "let _ = cwd;"),
  inj("sk105", "the-pending-record-cap-is-not-enforced", "inject/reclaim.rs", "for name in drop_oldest(&mut pending, PENDING_MAX, |p| p.first_seen_at) {", "for name in Vec::<String>::new() {"),
  inj("sk106", "a-pending-record-over-the-cap-is-not-recorded-as-abandoned", "inject/reclaim.rs", "        side.record_released(&name, ReleaseReason::Abandoned, now_f);\n    }\n    side.pending = pending;", "        let _ = &name;\n    }\n    side.pending = pending;"),
  inj("sk107", "the-released-record-cap-is-not-enforced-by-an-injection", "inject.rs", "        side.bound_released();\n        side.bound_readopted();\n        persist(", "        side.bound_readopted();\n        persist("),
  inj("sk108", "the-readopted-record-cap-is-not-enforced-by-an-injection", "inject.rs", "        side.bound_released();\n        side.bound_readopted();\n        persist(", "        side.bound_released();\n        persist("),
  inj("sk109", "a-readopt-bounds-the-released-records-too", "inject/released.rs", "        side.bound_readopted();\n        persist(", "        side.bound_released();\n        side.bound_readopted();\n        persist("),
  inj("sk110", "the-liveness-check-is-asked-about-the-calling-session", "inject.rs", "if sid == args.session_id {", "if false {"),
  inj("sk111", "a-worktree-keeps-a-pending-reclaim-record", "inject.rs", "side.pending = Default::default();", "let _ = &side;"),
  inj("sk112", "an-in-cwd-child-named-with-two-leading-dots-is-not-escaped", "inject/target.rs", ".to_string_lossy().starts_with(\"..\")", ".to_string_lossy() == \"..\""),
  inj("sk113", "a-pending-record-keeps-duplicate-dead-fingerprints", "inject/sidecar.rs", "if !dead_fingerprints.contains(&fp) {", "if true {"),
  inj("sk114", "the-would-place-probe-is-created-into-a-directory-already-there", "inject/place.rs", "match fs::create_dir(&dir) {", "match fs::create_dir_all(&dir) {", "inject::place::"),
  inj("sk115", "a-walk-follows-a-link", "fs_guard.rs", "let Ok(meta) = e.metadata() else { continue };", "let Ok(meta) = fs::metadata(e.path()) else { continue };", "fs_guard::"),
  inj("sk116", "a-users-directory-refuses-any-reparse-point", "fs_guard.rs", "        LinkRule::NameSurrogate => is_symlink,", "        LinkRule::NameSurrogate => is_symlink || attributes_are_a_link(attributes),", "fs_guard::"),
  inj("sk117", "the-sidecar-and-manifest-are-written-compact", "inject.rs", "serde_json::to_vec_pretty(value).unwrap_or_default()", "serde_json::to_vec(value).unwrap_or_default()", "inject::tests::the_sidecar_and_manifest_bytes"),
  inj("sk119", "an-edit-after-the-orphan-was-remembered-is-replaced-by-the-repair", "inject/reclaim.rs", "if !matches_recorded(current.as_deref(), Some(&rec.dead_fingerprints), || None) {", "if false && !matches_recorded(current.as_deref(), Some(&rec.dead_fingerprints), || None) {"),
  inj("sk120", "a-failed-tracked-check-is-not-backed-off", "inject/reclaim.rs", "(now + NEGATIVE_BACKOFF_MS, true)\n            }\n        };", "(now, true)\n            }\n        };"),
  inj("sk121", "a-name-another-session-claims-skips-the-fingerprint-gate", "inject.rs", "if exists && (claimed_by_me_or_other || side.readopted.contains(name)) {", "if exists && (my_prev.contains(name) || side.readopted.contains(name)) {"),
  { id: "sk118", name: "a-forbidden-skip-does-not-fail", file: "crates/loom-contract/src/test_support.rs", old: "assert!(!no_skip, ", new: "assert!(true || !no_skip, ", crate: "loom-contract", filter: "test_support::" },
];
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "mutants.json");
fs.writeFileSync(out, "[\n" + spec.map((m) => "  " + JSON.stringify(m)).join(",\n") + "\n]\n");
// every `old` must occur exactly once in its file
let bad = 0;
for (const m of spec) {
  const text = fs.readFileSync(m.file, "utf8").replaceAll("\r\n", "\n");
  const n = text.split(m.old).length - 1;
  if (n !== 1) { console.log(`BAD ${m.id}: ${n} occurrences`); bad++; }
}
console.log(`${spec.length} mutants, ${bad} bad`);
process.exit(bad ? 1 : 0);
