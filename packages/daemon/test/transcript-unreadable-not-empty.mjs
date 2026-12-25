import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1) — pure file IO, no daemon/Db
// A transcript that is THERE and cannot be read never reads as an EMPTY one (card 7080d68c): the readers throw
// TranscriptContentUnreadableError, and `transcriptMayHaveTurns` (what the deciding callers ask) answers true.
// "Cannot be read" is a folder in the file's place, and a stubbed too-large error; no large file is made.
//
// Run: 1) build (shared + daemon), 2) node packages/daemon/test/transcript-unreadable-not-empty.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { stripComments } from "./_strip-comments.mjs";

useOwnLoomHome("tx-unreadable-home-");
// @decision a92a0913 — `claudeConfigHome()` reads this ahead of the home folder: never the owner's transcripts.
const configDir = mkdtempManaged("tx-unreadable-claude-");
process.env.HOME = configDir;
process.env.USERPROFILE = configDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const claude = await import("../dist/pty/claude-transcript.js");
const codex = await import("../dist/pty/codex-transcript.js");
const T = await import("../dist/sessions/transcript.js");
const { TranscriptContentUnreadableError: Unreadable } = await import("../dist/pty/transcript-text.js");

let failed = 0;
async function scenario(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e?.stack ?? e).split("\n").slice(0, 6).join("\n     ")}`); }
}
const dir = mkdtempManaged("tx-unreadable-");
const cwd = mkdtempManaged("tx-unreadable-cwd-");
const turn = JSON.stringify({ type: "user", message: { content: "hello" } }) + "\n";
const PARSERS = { claude: claude.parseTranscriptFile, codex: codex.parseTranscriptFile };
/** The engine file of session `id` for this test's cwd, inside its own config folder. */
function engineFile(id) {
  const f = claude.engineTranscriptPath(cwd, id);
  assert.ok(f.startsWith(configDir), `the transcript stays in the test's own folder: ${f}`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  return f;
}
const ID = (n) => `${String(n).repeat(8)}-2222-3333-4444-555555555555`;
/** Run with every read of `file` failing as `code`. */
function failingRead(file, code, fn) {
  const read = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === file) throw Object.assign(new Error(code), { code });
    return read(p, ...rest);
  };
  try { return fn(); } finally { fs.readFileSync = read; }
}

await scenario("a missing file is an empty transcript, as before", () => {
  for (const [name, parse] of Object.entries(PARSERS)) assert.deepEqual(parse(path.join(dir, "none.jsonl")), [], name);
});

await scenario("a file that is there and cannot be read throws, by its name only", () => {
  const folder = path.join(dir, "a-folder.jsonl");
  fs.mkdirSync(folder);
  const file = path.join(dir, "big.jsonl");
  fs.writeFileSync(file, turn);
  for (const [name, parse] of Object.entries(PARSERS)) {
    assert.throws(() => parse(folder), (e) => e instanceof Unreadable && e.code === "EISDIR", name);
    for (const code of ["ERR_STRING_TOO_LONG", "ERR_FS_FILE_TOO_LARGE", "EACCES", "EBUSY"]) {
      assert.throws(() => failingRead(file, code, () => parse(file)), (e) => {
        assert.ok(e instanceof Unreadable, `${name} ${code}: ${e}`);
        assert.ok(e.message.includes("big.jsonl") && e.message.includes(code) && !e.message.includes(dir), e.message);
        return true;
      });
    }
  }
});

const ASKED = [{ role: "user", text: "asked" }];
const NOT_ENTRIES = ["null", "[null]", "7", "\"s\""];
for (const [name, entry] of [
  ["claude", { type: "user", message: { content: [null, 7, { type: "text", text: "asked" }] } }],
  ["codex", { type: "response_item", payload: { type: "message", role: "user", content: [null, 7, { type: "input_text", text: "asked" }] } }],
]) {
  await scenario(`${name}: a line that is not an object, or a null part inside one, is skipped`, () => {
    const file = path.join(dir, `${name}-odd.jsonl`);
    fs.writeFileSync(file, [...NOT_ENTRIES, JSON.stringify(entry), ""].join("\n"));
    assert.deepEqual(PARSERS[name](file), ASKED);
  });
}

await scenario("the deciding question: no transcript and no turn are false, unreadable is true", () => {
  assert.equal(T.transcriptMayHaveTurns(cwd, ID(1)), false, "no file");
  fs.writeFileSync(engineFile(ID(2)), "");
  assert.equal(T.transcriptMayHaveTurns(cwd, ID(2)), false, "read, holds no turn");
  const full = engineFile(ID(3));
  fs.writeFileSync(full, turn);
  assert.equal(T.transcriptMayHaveTurns(cwd, ID(3)), true);
  const { warn } = console;
  console.warn = () => {};
  try {
    assert.equal(failingRead(full, "ERR_STRING_TOO_LONG", () => T.transcriptMayHaveTurns(cwd, ID(3))), true);
    fs.mkdirSync(engineFile(ID(4)));
    assert.equal(T.transcriptMayHaveTurns(cwd, ID(4)), true, "a folder in the file's place");
  } finally { console.warn = warn; }
  assert.throws(() => failingRead(full, "EACCES", () => T.readTranscript(cwd, ID(3))), Unreadable);
});

await scenario("the service decides nothing from a bare transcript read", () => {
  const src = stripComments(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "sessions", "service.ts"), "utf8"));
  assert.ok(!/(?<![\w$])readTranscript\s*\(/.test(src), "use transcriptMayHaveTurns");
  assert.equal(src.match(/transcriptMayHaveTurns\(/g)?.length, 5);
  assert.equal(src.match(/transcriptTurnState\(/g)?.length, 1); // the manager kickoff, which asks again
});

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
await finishAndExit(failed === 0 ? 0 : 1);
