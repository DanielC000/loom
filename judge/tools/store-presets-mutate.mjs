// Usage: node judge/tools/store-presets-mutate.mjs <mutant id|all|list> [--root <tree>] [--apply]
// `--apply` writes ONE mutant and leaves it, without running anything: for a throwaway copy, to build the differential's Rust side from a known-bad tree.
// Card 2b280a30: applies ONE source mutant of the loom-store preset prompt and suggestion repositories to a tree, runs
// `cargo test -p loom-store --lib -- presets::tests` and restores the file. A mutant is RED (killed) when the run fails. `all` prints one RED/ALIVE line per mutant.
// A mutant is a list of exact-once text edits in one file (a CRLF checkout is handled); an edit that does not match exactly once is an ERROR, not a verdict.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PS = "crates/loom-store/src/presets.rs";
const PRESET_DUP = 'exists(conn, "SELECT 1 FROM preset_prompts WHERE TRIM(prompt) = ? LIMIT 1", [normalized])?';
const SUGGESTION_DUP = 'exists(conn, "SELECT 1 FROM preset_prompt_suggestions WHERE TRIM(prompt) = ? LIMIT 1", [normalized])?';

const MUTANTS = {
  "dedupe-checks-presets-only": { file: PS, edits: [[SUGGESTION_DUP, "false"]] },
  "dedupe-checks-suggestions-only": { file: PS, edits: [[PRESET_DUP, "false"]] },
  "dedupe-against-pending-suggestions-only": {
    file: PS,
    edits: [['"SELECT 1 FROM preset_prompt_suggestions WHERE TRIM(prompt) = ? LIMIT 1"', "\"SELECT 1 FROM preset_prompt_suggestions WHERE status = 'pending' AND TRIM(prompt) = ? LIMIT 1\""]],
  },
  "dedupe-without-trim": { file: PS, edits: [["let normalized = js_trim(prompt);", "let normalized = prompt;"]] },
  "dedupe-trims-like-rust-not-javascript": { file: PS, edits: [["let normalized = js_trim(prompt);", "let normalized = prompt.trim();"]] },
  "dedupe-reason-of-a-preset-is-the-suggestion-one": { file: PS, edits: [["return Ok(Some(DEDUPED_BY_PRESET));", "return Ok(Some(DEDUPED_BY_SUGGESTION));"]] },
  "a-fresh-suggestion-stores-its-prompt-trimmed": { file: PS, edits: [["insert_suggestion(tx, label, prompt, rationale)?", "insert_suggestion(tx, label, js_trim(prompt), rationale)?"]] },
  "preset-position-is-the-count-not-max-plus-one": {
    file: PS,
    edits: [["(SELECT COALESCE(MAX(position), -1) + 1 FROM preset_prompts)", "(SELECT COUNT(*) FROM preset_prompts)"]],
  },
  "preset-position-is-the-max-not-max-plus-one": {
    file: PS,
    edits: [["(SELECT COALESCE(MAX(position), -1) + 1 FROM preset_prompts)", "(SELECT COALESCE(MAX(position), 0) FROM preset_prompts)"]],
  },
  "suggestion-position-counts-only-pending": {
    file: PS,
    edits: [["(SELECT COALESCE(MAX(position), -1) + 1 FROM preset_prompt_suggestions)", "(SELECT COUNT(*) FROM preset_prompt_suggestions WHERE status = 'pending')"]],
  },
  "list-breaks-position-ties-by-id": { file: PS, edits: [["FROM preset_prompts ORDER BY position, rowid", "FROM preset_prompts ORDER BY position, id"]] },
  "suggestion-list-includes-every-status": { file: PS, edits: [["FROM preset_prompt_suggestions WHERE status = 'pending' ORDER BY position, rowid", "FROM preset_prompt_suggestions ORDER BY position, rowid"]] },
  "an-empty-patch-bumps-updated-at": { file: PS, edits: [["if !sets.is_empty() {", "if true {"]] },
  "an-update-drops-the-position": { file: PS, edits: [['.set_opt("position", patch.position)', ""]] },
  "adopt-does-not-flip-the-suggestion": { file: PS, edits: [["claim(tx, id, &SuggestionStatus::Adopted)?", "claim(tx, id, &SuggestionStatus::Pending)?"]] },
  "adopt-mints-the-trimmed-prompt": { file: PS, edits: [["create(tx, &s.label, &s.prompt)?", "create(tx, &s.label, js_trim(&s.prompt))?"]] },
  "adopt-of-a-non-pending-suggestion-answers-not-found": { file: PS, edits: [["Claimed::NotPending(status) => Ok(Adopt::NotPending(status)),", "Claimed::NotPending(_) => Ok(Adopt::NotFound),"]] },
  "dismiss-of-a-non-pending-suggestion-succeeds": { file: PS, edits: [["Claimed::NotPending(status) => Dismiss::NotPending(status),", "Claimed::NotPending(_) => Dismiss::Done,"]] },
  "the-claim-ignores-the-pending-status": { file: PS, edits: [[" WHERE id = ?3 AND status = 'pending' RETURNING *", " WHERE id = ?3 RETURNING *"]] },
  "adopt-is-not-one-transaction": {
    file: PS,
    edits: [
      [
        "    in_tx(conn, |tx| match claim(tx, id, &SuggestionStatus::Adopted)? {\n        Claimed::Won(s) => Ok(Adopt::Adopted(create(tx, &s.label, &s.prompt)?)),\n        Claimed::NotFound => Ok(Adopt::NotFound),\n        Claimed::NotPending(status) => Ok(Adopt::NotPending(status)),\n    })",
        "    (|tx: &Connection| -> Result<Adopt, StoreError> {\n        match claim(tx, id, &SuggestionStatus::Adopted)? {\n            Claimed::Won(s) => Ok(Adopt::Adopted(create(tx, &s.label, &s.prompt)?)),\n            Claimed::NotFound => Ok(Adopt::NotFound),\n            Claimed::NotPending(status) => Ok(Adopt::NotPending(status)),\n        }\n    })(conn)",
      ],
    ],
  },
};

const args = process.argv.slice(2);
const id = args[0];
const root = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : ".");

if (id === "list" || !id) {
  for (const k of Object.keys(MUTANTS)) console.log(k);
  process.exit(0);
}

function run(name) {
  const m = MUTANTS[name];
  const target = path.join(root, m.file);
  const original = fs.readFileSync(target, "utf8");
  const crlf = original.includes("\r\n");
  const eol = (text) => (crlf ? text.replaceAll("\n", "\r\n") : text);
  let mutated = original;
  for (const [from, to] of m.edits) {
    if (mutated.split(eol(from)).length !== 2) return { name, error: `an edit must match exactly once in ${m.file}: ${from.slice(0, 60)}` };
    mutated = mutated.replace(eol(from), () => eol(to));
  }
  fs.writeFileSync(target, mutated);
  if (args.includes("--apply")) return { name, applied: true };
  try {
    const r = spawnSync("cargo", ["test", "-p", "loom-store", "--lib", "-j", "4", "--no-fail-fast", "--", "presets::tests", "--test-threads=2"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    const text = `${r.stdout}${r.stderr}`;
    const failing = [...new Set([...text.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((x) => x[1]))];
    return { name, status: r.status, failing, brokeBuild: /^error: could not compile/m.test(text) };
  } finally {
    fs.writeFileSync(target, original);
  }
}

const names = id === "all" ? Object.keys(MUTANTS) : [id];
let notKilled = 0;
for (const name of names) {
  if (!MUTANTS[name]) {
    console.error(`unknown mutant ${name}`);
    process.exit(2);
  }
  const r = run(name);
  if (r.applied) {
    console.log(`APPLIED   ${name}  (left in the tree; use only on a throwaway copy)`);
  } else if (r.error) {
    console.log(`ERROR     ${name}  ${r.error}`);
    notKilled++;
  } else if (r.brokeBuild) {
    console.log(`BUILD-ERR ${name}  (the mutant did not compile; not a verdict)`);
    notKilled++;
  } else if (r.status === 0) {
    console.log(`ALIVE     ${name}`);
    notKilled++;
  } else {
    const shown = r.failing.slice(0, 3).join(", ");
    console.log(`RED       ${name}  <- ${shown}${r.failing.length > 3 ? ` (+${r.failing.length - 3})` : ""}`);
  }
}
process.exit(notKilled === 0 ? 0 : 1);
