// Card 4050bdf1 (SECURITY): a text pasted into an empty CLI prompt that starts with `!` runs as a shell command
// on the host. Loom pasted chat messages unchanged. Everything here is proven at the seam: the bytes written
// to a FAKE terminal. No engine is started and nothing is sent to a real session.
//
// RUN: node test/pty-submit-command-prefix.mjs   (needs the daemon built: reads ../dist)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { waitUntil } from "./_wait.mjs";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

process.env.LOOM_HOME = mkdtempManaged("loom-cmdprefix-");
process.env.CODEX_HOME = mkdtempManaged("loom-cmdprefix-codex-");
process.env.LOOM_MODE_LOG_POLL_MS = "10";
process.env.LOOM_RESUME_MODE_POLL_MS = "10";

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const fakes = new Map();
const codexFakes = new Map();
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const writes = [];
    const fake = { ...super.createPty(opts), write: (d) => { writes.push(d); }, writes };
    fakes.set(opts.sessionId, fake);
    return fake;
  }
  createCodexPty(opts) {
    let onData = null, onExit = null;
    const writes = [];
    const fake = {
      pid: 7171, write: (d) => { writes.push(d); }, writes,
      onData(cb) { onData = cb; return { dispose() { onData = null; } }; },
      onExit(cb) { onExit = cb; return { dispose() { onExit = null; } }; },
      kill() { const cb = onExit; onExit = null; cb?.({ exitCode: 0 }); },
      resize() {}, push: (t) => onData?.(t),
    };
    codexFakes.set(opts.sessionId, fake);
    return fake;
  }
}
const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });

const PREFIX = "[not run as a command, sent as text] ";
const START = "\x1b[200~", END = "\x1b[201~";
// The body of the last paste, from the per-call write log. `null` = nothing pasted.
const lastPaste = (writes) => {
  const a = writes.lastIndexOf(START), b = writes.indexOf(END, a + 1);
  return a === -1 || b === -1 ? null : writes.slice(a + 1, b).join("");
};
const spawnBase = (sessionId, extra = {}) => ({
  sessionId, cwd: process.env.LOOM_HOME,
  permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
  geometry: { cols: 120, rows: 40 }, sessionEnv: {}, ...extra,
});
let n = 0;
function claude(extra) {
  const id = `cmd-${++n}`;
  host.spawn(spawnBase(id, extra));
  host.deliverHook(id, { hook_event_name: "SessionStart" });
  return { id, writes: fakes.get(id).writes, live: host.live.get(id) };
}
const say = (id, text, tail, source = "system") =>
  host.enqueueStdin(id, text, source, undefined, undefined, "agent", undefined, undefined, undefined, "sender-a", tail);
/** What a fresh idle session is sent for `text`. */
function sent(text, tail) {
  const s = claude();
  say(s.id, text, tail);
  return lastPaste(s.writes);
}

try {
  // ---- every spelling of "starts with `!`" ----
  const leads = {
    none: "", space: "  ", newlines: "\n\r\n\t", nbsp: "\u00a0", ideographic: "\u3000", bom: "\ufeff",
    zeroWidth: "\u200b\u200d\u2060", bidi: "\u202e\u2066", del: "\x7f", combining: "\u0301\ufe0f",
    hangulFiller: "\u3164", braille: "\u2800", privateUse: "\ue000", loneSurrogate: "\udc00",
  };
  for (const [name, lead] of Object.entries(leads)) {
    const text = `${lead}!echo hi`;
    const got = sent(text);
    // A lone surrogate is replaced for warning-kind text only; an agent turn keeps it.
    check(`lead ${name}: the paste starts with Loom's words and keeps the original`, got === PREFIX + text);
  }
  const bang = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (String.fromCodePoint(cp).normalize("NFKC").startsWith("!")) bang.push(String.fromCodePoint(cp));
  }
  check(`(control) Unicode yields several NFKC-\`!\` code points (${bang.length})`, bang.length > 1 && bang.includes("!") && bang.includes("\uff01"));
  const missed = bang.filter((ch) => sent(`${ch}echo hi`) !== `${PREFIX}${ch}echo hi`);
  check(`every code point whose NFKC form starts with \`!\` is guarded (missed: ${missed.map((c) => c.codePointAt(0).toString(16)).join(",") || "none"})`, missed.length === 0);
  check("`!` that only appears after the control-byte strip is guarded", sent("\x1b\x07!echo hi") === `${PREFIX}!echo hi`);

  // ---- controls: nothing else is touched ----
  for (const [name, text] of [["inner !", "hi! there"], ["/clear", "/clear"], ["loom frame", "[loom:from-manager]\n!x"], ["only skipped characters", "  \u200b\n"], ["already prefixed", `${PREFIX}!x`]]) {
    check(`control ${name}: unchanged`, sent(text) === text);
  }

  // ---- queued turns: the head decides ----
  {
    const s = claude();
    say(s.id, "first");
    say(s.id, "!echo queued");
    say(s.id, "tail ! text");
    s.live.busy = false;
    host.reconcile();
    const got = lastPaste(s.writes) ?? "";
    check("a drained, coalesced turn with a `!` head is guarded once", got.startsWith(`${PREFIX}!echo queued`) && got.includes("tail ! text") && got.split(PREFIX).length === 2);
    check("the recorded written text is the guarded one", s.live.lastPrompt === got && s.live.giveUpOriginWrittenText === got);
    check("the queue entry keeps the literal text", s.live.giveUpOrigin[0].text === "!echo queued");
  }

  // ---- kickoff and rate-limit replay ----
  {
    const s = claude({ startupPrompt: "!echo kickoff" });
    await waitUntil(() => lastPaste(s.writes) !== null, { label: "kickoff paste", timeoutMs: 10_000 });
    check("a fresh spawn's kickoff is guarded", lastPaste(s.writes) === `${PREFIX}!echo kickoff`);
    s.writes.length = 0;
    Object.assign(s.live, { rateLimited: true, rateLimitKilledTurn: true, busy: false });
    host.resumeAfterRateLimit(s.id);
    check("the rate-limit replay is guarded and not prefixed twice", lastPaste(s.writes) === `${PREFIX}!echo kickoff`);
  }

  // ---- the composer's mark ----
  check("a marked entry's `!` reaches the prompt as typed", sent("!echo mine", { commandStart: true }) === "!echo mine");
  {
    const s = claude();
    say(s.id, "!echo mine", { commandStart: true }, "human");
    check("the human's literal owner text is untouched", s.live.giveUpOrigin[0].text === "!echo mine");
    Object.assign(s.live, { rateLimited: true, rateLimitKilledTurn: true, busy: false });
    s.writes.length = 0;
    host.resumeAfterRateLimit(s.id);
    check("a replay that carries the marked origin keeps the command", lastPaste(s.writes) === "!echo mine");
  }
  // The exemption compares the STRIPPED head text, so it has to run behind the control-byte strip.
  check("a marked command with a control byte in it is stripped and stays a command", sent("!echo \x07mine", { commandStart: true }) === "!echo mine");
  for (const [name, entries] of [
    ["mark on a non-head entry only", [["!echo other"], ["mine", { commandStart: true }]]],
    ["a marked head with an unmarked member behind it", [["!echo mine", { commandStart: true }], ["other"]]],
    ["a marked entry that is only blanks, ahead of a `!`", [["  ", { commandStart: true }], ["!echo other", { commandStart: true }]]],
  ]) {
    const s = claude();
    say(s.id, "first");
    for (const [text, tail] of entries) say(s.id, text, tail);
    s.live.busy = false;
    host.reconcile();
    const got = lastPaste(s.writes) ?? "";
    check(`${name}: drained as one turn`, got.includes("echo") && got.includes(entries[1][0].trim()));
    // A blank head's `!` follows a separator, so it opens no shell mode; the other two must be guarded.
    check(`${name}: does not start a command`, got.startsWith(PREFIX) || !got.trimStart().startsWith("!"));
  }

  // ---- who may set the mark (source text) ----
  {
    const srcDir = fileURLToPath(new URL("../src", import.meta.url));
    const setters = fs.readdirSync(srcDir, { recursive: true }).filter((f) => f.endsWith(".ts"))
      .flatMap((f) => (fs.readFileSync(path.join(srcDir, f), "utf8").match(/\{ commandStart: true \}|commandStart: true,/g) ?? []).map(() => f.replaceAll("\\", "/")));
    const outsideHost = setters.filter((f) => f !== "pty/host.ts");
    check(`only the web composer route sets the mark (${outsideHost.join(",")})`, outsideHost.length === 1 && outsideHost[0] === "gateway/server.ts");
  }

  // ---- codex: the guard runs on the FOLDED text ----
  async function codex(text, tail) {
    const id = `cmd-${++n}`;
    host.spawn(spawnBase(id, { role: "worker", harness: "codex" }));
    const fake = codexFakes.get(id);
    fake.push("OpenAI Codex (v1.2.3)\n│ model:     gpt-6-astra medium                          │\n›  Ask Codex to do anything\n");
    await waitUntil(() => host.liveCodex.get(id)?.bootReady === true, { label: "codex boot" });
    say(id, text, tail);
    await waitUntil(() => host.liveCodex.get(id)?.enterPending === false, { label: "codex Enter" });
    return fake.writes.filter((w) => w !== "\r").join("");
  }
  check("codex: a plain `!` is guarded", await codex("!echo hi") === `${PREFIX}!echo hi`);
  check("codex: a zero-width lead the fold elides is guarded", await codex("\u200b!echo hi") === `${PREFIX}!echo hi`);
  // U+FE57 folds to `!`; whatever the fold leaves, the write must never start with it.
  check("codex: a small-form `!` is guarded", (await codex("\ufe57echo hi")).startsWith(PREFIX));
  // Pins the order: the guard reads what is really written. The fold turns this lead into `?`, so no `!` leads.
  check("codex: a lead the fold turns into `?` is judged after the fold", await codex("\ue000!echo hi") === "?!echo hi");
  check("codex: the composer's mark passes", await codex("!echo mine", { commandStart: true }) === "!echo mine");
  check("codex control: ordinary text unchanged", await codex("hi! there") === "hi! there");
} finally {
  for (const f of [...fakes.values(), ...codexFakes.values()]) { try { f.kill(); } catch { /* ignore */ } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
