import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 081a51d2 — every codex rollout lookup by conversation id matches ONLY a full-UUID id against an exact
// `-<id>.jsonl` filename suffix. The old `f.includes(id)` let a fragment (the last uuid group, even "e")
// resolve to a victim's rollout — both `resolveTranscriptFile` (read/exists/snapshot/ctx telemetry) and the
// archive restore walk (`restoreArchivedCodexRollout`, which MOVES a file) shared it.
//
// Hermetic: a temp CODEX_HOME/LOOM_HOME with planted rollout files; no real codex, no real ~/.codex.
// Run: pnpm --filter @loom/daemon build, then node test/codex-rollout-exact-uuid-lookup.mjs
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const codexHome = mkdtempManaged("loom-codex-exact-codexhome-");
process.env.CODEX_HOME = codexHome;
process.env.LOOM_HOME = mkdtempManaged("loom-codex-exact-loomhome-");

const { resolveTranscriptFile, transcriptExists } = await import("../dist/pty/codex-transcript.js");
const { restoreArchivedCodexRollout } = await import("../dist/pty/codex-rollout-archive.js");
const { rolloutFileNamesConversation } = await import("../dist/pty/engine-session-id.js");

const ID = "0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90";
const dayDir = path.join(codexHome, "sessions", "2026", "09", "07");
fs.mkdirSync(dayDir, { recursive: true });
const file = path.join(dayDir, `rollout-2026-09-07T00-00-00-${ID}.jsonl`);
fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { session_id: ID, cwd: "/x" } }) + "\n");

const norm = (p) => (p ? path.normalize(p) : p);
check("full id resolves to its rollout", norm(resolveTranscriptFile("/x", ID)) === norm(file));
check("full id: transcriptExists true", transcriptExists("/x", ID) === true);
for (const [label, frag] of [
  ["last uuid group", "2a5e6c7d8b90"],
  ["first group", "0b3f6a52"],
  ["single char", "e"],
  ["a dash", "-"],
  ["the empty string", ""],
  ["a suffix without the dash boundary", ID.slice(1)],
  ["id + extra tail", `${ID}0`],
  ["non-UUID synthetic id", "eng-m1-b"],
]) {
  check(`fragment/non-UUID (${label}) resolves to NOTHING`, resolveTranscriptFile("/x", frag) === null && transcriptExists("/x", frag) === false);
}
check("an UPPER-cased full id does not match the lowercase filename (exact, case-sensitive suffix)", resolveTranscriptFile("/x", ID.toUpperCase()) === null);

// The pure predicate (shared by the live scan, the archive walk and the archive hint check).
check("predicate: exact -<uuid>.jsonl suffix", rolloutFileNamesConversation(`rollout-t-${ID}.jsonl`, ID) === true);
check("predicate: wrong extension", rolloutFileNamesConversation(`rollout-t-${ID}.json`, ID) === false);
check("predicate: no dash boundary", rolloutFileNamesConversation(`${ID}.jsonl`, ID) === false);
check("predicate: non-string", rolloutFileNamesConversation(`rollout-t-${ID}.jsonl`, 42) === false);

// Archive restore (moves a file): a fragment must restore NOTHING; the full id still restores.
{
  const sessionsRoot = path.join(codexHome, "sessions");
  const archiveRoot = mkdtempManaged("loom-codex-exact-archive-");
  const archDay = path.join(archiveRoot, "2026", "09", "08");
  fs.mkdirSync(archDay, { recursive: true });
  const ID2 = "1c4a7b63-0d2f-4e8b-9a21-3b6f7d8e9ca1";
  const archived = path.join(archDay, `rollout-2026-09-08T00-00-00-${ID2}.jsonl`);
  fs.writeFileSync(archived, "{}\n");
  const frag = restoreArchivedCodexRollout("3b6f7d8e9ca1", { sessionsRoot, archiveRoot });
  check("archive restore: a fragment restores nothing and leaves the archived file in place", frag.restored === false && fs.existsSync(archived));
  const full = restoreArchivedCodexRollout(ID2, { sessionsRoot, archiveRoot });
  check("archive restore: the full id still restores its rollout to the live path", full.restored === true && fs.existsSync(path.join(sessionsRoot, "2026", "09", "08", path.basename(archived))));
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
