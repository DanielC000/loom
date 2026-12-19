// Usage: node judge/tools/config-validator-mutate.mjs <mutant id|all|list> [--root <tree>]
// Card 025abafa: applies ONE source mutant of the config validators, tier lists and masks to a copy of the tree, runs the package's tests
// and restores the file. A mutant is RED (killed) when the run fails. `all` prints one RED/ALIVE line per mutant with the failing tests.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PS = "crates/loom-contract/src/config/project_schema.rs";
const LG = "crates/loom-contract/src/config/lead_guard.rs";
const SC = "crates/loom-contract/src/config/schema.rs";
const HO = "crates/loom-contract/src/config/host.rs";
const PA = "crates/loom-contract/src/config/patch.rs";
const PO = "crates/loom-contract/src/config/policies.rs";
const MK ="crates/loom-store/src/mask.rs";
const C = "loom-contract";
const S = "loom-store";

const MUTANTS = {
  "list-harness-dropped": { file: PS, pkg: C, from: 'HUMAN_ONLY_PROJECT_CONFIG_KEYS: &[&str] = &["harness"];', to: "HUMAN_ONLY_PROJECT_CONFIG_KEYS: &[&str] = &[];" },
  "list-nested-entry-dropped": { file: PS, pkg: C, from: '    "orchestration.attachmentMaxCount",\n];', to: "];" },
  "list-non-clearable-entry-dropped": { file: PS, pkg: C, from: '&["orchestration.gateCommand", "orchestration.ungatedLandingCheckCommand"];', to: '&["orchestration.gateCommand"];' },
  "agent-accepts-gateCommand": { file: PS, pkg: C, from: '    "gateCommand",\n    "gateCommandTimeoutMs",', to: '    "gateCommandTimeoutMs",' },
  "agent-accepts-sessionEnv": { file: PS, pkg: C, from: 'omit(&human, &["sessionEnv", "harness", "permission"])', to: 'omit(&human, &["harness", "permission"])' },
  "agent-accepts-harness": { file: PS, pkg: C, from: 'omit(&human, &["sessionEnv", "harness", "permission"])', to: 'omit(&human, &["sessionEnv", "permission"])' },
  "agent-accepts-startupModeCycles": { file: PS, pkg: C, from: "permission(AGENT_PERMISSION_MODE_ALLOWLIST, false)", to: "permission(AGENT_PERMISSION_MODE_ALLOWLIST, true)" },
  "agent-mode-allowlist-widened": { file: PS, pkg: C, from: 'ALLOWLIST: &[&str] = &["acceptEdits"];', to: 'ALLOWLIST: &[&str] = &["acceptEdits", "plan"];' },
  "agent-mode-precheck-removed": { file: PS, pkg: C, from: "if let Some(mode) = mode.filter(|m| !AGENT_PERMISSION_MODE_ALLOWLIST.contains(m)) {", to: "if let Some(mode) = mode.filter(|m| m.is_empty()) {" },
  "lead-nested-write-refusal-removed": { file: LG, pkg: C, from: "find(|p| has_nested_key(w.config, p))", to: "find(|p| has_nested_key(w.config, p) && p.is_empty())" },
  "lead-top-level-write-refusal-removed": { file: LG, pkg: C, from: "c.get(**k).is_some())) {", to: "c.get(**k).is_some() && k.is_empty())) {" },
  "lead-unset-refusal-removed": { file: LG, pkg: C, from: "        if unset_drops_config_path(k, stored, w.unset) {", to: "        if k.is_empty() && unset_drops_config_path(k, stored, w.unset) {" },
  "lead-replace-refusal-removed": { file: LG, pkg: C, from: "        if w.replace && stored {", to: "        if w.replace && stored && k.is_empty() {" },
  "lead-gate-blank-allowed": { file: LG, pkg: C, from: "if written.is_some() && !is_non_blank(written) {", to: "if written.is_some() && !is_non_blank(written) && k.is_empty() {" },
  "lead-permission-existing-mode-unguarded": { file: LG, pkg: C, from: "    touched.then_some(rejection)", to: "    (touched && rejection.is_empty()).then_some(rejection)" },
  "schema-unknown-key-accepted": { file: SC, pkg: C, from: '[one] => push_aborting(issues, path, format!("Unrecognized key: {one}")),', to: "[_one] => {}," },
  "schema-proto-key-unrecognized": { file: SC, pkg: C, from: '.filter(|k| k.as_str() != "__proto__" && ', to: ".filter(|k| " },
  "schema-url-not-trimmed": { file: SC, pkg: C, from: "let text = if s.url { js_trim(text) } else { text };", to: "let text = text;" },
  "schema-array-refinement-skipped-after-any-issue": { file: SC, pkg: C, from: "let aborted = issues[before..].iter().any(|i| i.aborting);", to: "let aborted = issues.len() > before;" },
  "schema-array-refinement-always-runs": { file: SC, pkg: C, from: "    if !aborted {\n        if let Some(extra) = spec.extra {", to: "    if true {\n        if let Some(extra) = spec.extra {" },
  "schema-integer-keys-not-first": { file: SC, pkg: C, from: "ints.sort_by_key(|k| array_index(k));", to: "" },
  "patch-rotation-guard-removed": { file: PA, pkg: C, from: "if options.additive_only_rotation_guard {", to: "if options.additive_only_rotation_guard && false {" },
  "patch-deny-guard-removed": { file: PA, pkg: C, from: "if options.additive_only_permission_deny_guard {", to: "if options.additive_only_permission_deny_guard && false {" },
  "patch-unset-prune-removed": { file: PA, pkg: C, from: "            if inner.is_empty() {", to: "            if false && inner.is_empty() {" },
  "patch-collision-missed": { file: PA, pkg: C, from: "                    None => return false,", to: "                    None => return true," },
  "session-env-dotted-key-allowed": { file: PS, pkg: C, from: ".find(|k| k.contains('.') && !prior.is_some_and(", to: ".find(|k| k.is_empty() && !prior.is_some_and(" },
  "session-env-claude-config-dir-allowed": { file: PS, pkg: C, from: ".find(|k| is_claude_config_dir_env_key(k, windows))?;", to: ".find(|k| is_claude_config_dir_env_key(k, windows) && k.is_empty())?;" },
  "host-claude-config-dir-case-sensitive-on-windows": { file: HO, pkg: C, from: 'key.to_uppercase() == "CLAUDE_CONFIG_DIR"', to: 'key == "CLAUDE_CONFIG_DIR"' },
  "host-join-trailing-separator-dropped": { file: HO, pkg: C, from: "} else if !tail.is_empty() && trailing {", to: "} else if false {" },
  "policy-unknown-key-json-quoted": { file: PO, pkg: C, from: 'format!("{at}: unknown key \\"{k}\\"")', to: 'format!("{at}: unknown key {}", json_quote(k))' },
  "policy-scope-whitespace-is-rust-whitespace": { file: PO, pkg: C, from: "!s.chars().any(is_js_space)", to: "!s.chars().any(char::is_whitespace)" },
  "host-loopback-allowed": { file: HO, pkg: C, from: 'matches!(c.as_str(), "0.0.0.0" | "::" | "::1")', to: 'matches!(c.as_str(), "0.0.0.0" | "::")' },
  "mask-session-env-removed": { file: MK, pkg: S, from: '.get("sessionEnv").and_then(mask_session_env)', to: '.get("sessionEnv").and_then(|e| e.as_object().cloned())' },
  "history-session-env-object-only": { file: "crates/loom-store/src/config_history.rs", pkg: S, from: '("sessionEnv", env) => mask_session_env(env).map(Value::Object),', to: '("sessionEnv", env) => env.as_object().and_then(|_| mask_session_env(env)).map(Value::Object),' },
  "purge-session-env-object-only": { file: "crates/loom-store/src/migrate/purge.rs", pkg: S, from: 'blob.get("sessionEnv").and_then(mask_session_env)', to: 'blob.get("sessionEnv").filter(|v| v.is_object()).and_then(mask_session_env)' },
  "schema-non-integer-not-aborting": { file: SC, pkg: C, from: 'push_aborting(issues, path, "Invalid input: expected int, received number");', to: 'push(issues, path, "Invalid input: expected int, received number");' },
  "mask-session-env-string-not-masked": { file: MK, pkg: S, from: "Value::String(s) => (0..s.encode_utf16().count())", to: "Value::String(s) => (0..s.encode_utf16().count() * 0)" },
  "mask-session-env-array-not-masked": { file: MK, pkg: S, from: "Value::Array(items) => items.iter().enumerate()", to: "Value::Array(items) => items.iter().take(0).enumerate()" },
  "echo-webhook-port-ignored": { file: MK, pkg: S, from: "parsed_host_with_port(&parsed) == WEBHOOK_MASK_HOST", to: "parsed.host_str() == Some(WEBHOOK_MASK_HOST)" },
  "mask-webhook-removed": { file: MK, pkg: S, from: 'webhook.insert("url".into(), Value::String(masked));', to: "let _ = masked;" },
  "echo-session-env-accepted": { file: MK, pkg: S, from: "!value.is_empty() && prior.is_some_and(", to: "false && prior.is_some_and(" },
  "echo-webhook-accepted": { file: MK, pkg: S, from: "if prior.is_none_or(|p| p == url) {", to: "if true {" },
  "echo-webhook-matched-by-exact-text": { file: MK, pkg: S, from: 'parsed_host_with_port(&parsed) == WEBHOOK_MASK_HOST || parsed.path().trim_end_matches(\'/\') == "/***"', to: 'url == "https://***"' },
};

const args = process.argv.slice(2);
const id = args[0];
const root = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : ".");
if (id === "list" || !id) {
  for (const [k, m] of Object.entries(MUTANTS)) console.log(`${k} ${m.pkg}`);
  process.exit(0);
}

function run(name) {
  const m = MUTANTS[name];
  const target = path.join(root, m.file);
  const original = fs.readFileSync(target, "utf8");
  const eol = (text) => (original.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text);
  const [from, to] = [eol(m.from), eol(m.to)];
  if (original.split(from).length !== 2) return { name, error: `the replaced text must occur exactly once in ${m.file}` };
  fs.writeFileSync(target, original.replace(from, () => to));
  try {
    const r = spawnSync("cargo", ["test", "-p", m.pkg, "-j", "4", "--no-fail-fast", "--", "--test-threads=2"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    const text = `${r.stdout}${r.stderr}`;
    const failing = [...new Set([...text.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((x) => x[1]))];
    const brokeBuild = /^error: could not compile/m.test(text);
    return { name, status: r.status, failing, brokeBuild };
  } finally {
    fs.writeFileSync(target, original);
  }
}

const names = id === "all" ? Object.keys(MUTANTS) : [id];
let alive = 0;
for (const name of names) {
  if (!MUTANTS[name]) {
    console.error(`unknown mutant ${name}`);
    process.exit(2);
  }
  const r = run(name);
  if (r.error) {
    console.log(`ERROR     ${name}  ${r.error}`);
    alive++;
  } else if (r.brokeBuild) {
    console.log(`BUILD-ERR ${name}  (the mutant did not compile; not a verdict)`);
    alive++;
  } else if (r.status === 0) {
    console.log(`ALIVE     ${name}`);
    alive++;
  } else {
    const shown = r.failing.slice(0, 3).join(", ");
    console.log(`RED       ${name}  <- ${shown}${r.failing.length > 3 ? ` (+${r.failing.length - 3})` : ""}`);
  }
}
process.exit(alive === 0 ? 0 : 1);
