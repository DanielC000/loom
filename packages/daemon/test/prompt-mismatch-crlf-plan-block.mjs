// Card e1c157ad — A/B: does a CRLF current-plan block make the prompt-mismatch matcher raise a notice?
// HERMETIC: the REAL PtyHost state machine + a FAKE pty (createSeamHost). The hook payload is SYNTHESIZED, so this
// proves what the MATCHER does for each assumed engine-reported shape — NOT what the real engine reports (unproven).
// Run: node test/prompt-mismatch-crlf-plan-block.mjs  (build first)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `lm-crlf-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

class H extends createSeamHost(PtyHost) {
  createPty(o) { const b = super.createPty(o); return { ...b, write() {} }; }
}
const push = [];
const host = new H({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {}, onPromptMismatchUnmatched(sid, info) { push.push({ sid, info }); } });

let n = 0;
/** Returns { arms, mismatches, pushed } for one (intended, reported) pair on a fresh session. */
function run(intended, reported) {
  const sid = `s${n++}`;
  host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sid, { hook_event_name: "SessionStart" });
  const arms = [], mismatches = [];
  const orig = console.log;
  console.log = (m) => {
    if (typeof m !== "string") return;
    if (m.includes("[prompt-mismatch-arm]")) arms.push(m);
    else if (m.includes("[prompt-mismatch] ")) mismatches.push(m);
  };
  try {
    host.enqueueStdin(sid, intended);
    host.deliverHook(sid, { hook_event_name: "UserPromptSubmit", prompt: reported });
  } finally { console.log = orig; }
  return { arms, mismatches, pushed: push.filter((p) => p.sid === sid) };
}

const brief = "You are a bugfix worker.\n\nTask: do the thing.\n".repeat(20);
const planLf = "# Tagesplan\n\n- item one\n- item two\n\n## Later\nmore text\n".repeat(30);
const planCrlf = planLf.replace(/\n/g, "\r\n");
const digest = "\n\n[loom:project-memory] note a\nnote b\n[/loom:project-memory]";
const kick = (plan) => `${brief}\n\n[loom:current-plan x] frame\n\n${plan}\n[/loom:current-plan]${digest}`;
const lf = kick(planLf);
const crlf = kick(planCrlf);

// --- control: the LF twin, byte-identical report -> nothing fires
const ctl = run(lf, lf);
check("LF twin, reported identical: no mismatch", ctl.mismatches.length === 0 && ctl.arms.length === 0);
const ctl2 = run(crlf, crlf);
check("CRLF, reported identical: no mismatch (the write itself is not the problem)", ctl2.mismatches.length === 0);

// --- engine-reported shapes for the CRLF kickoff
const shapes = {
  "\\r\\n -> \\n (the card's claim)": crlf.replace(/\r\n/g, "\n"),
  "\\r dropped": crlf.replace(/\r/g, ""),
  "\\r -> \\n (so \\n\\n)": crlf.replace(/\r/g, "\n"),
  "\\r\\n -> \\r": crlf.replace(/\r\n/g, "\r"),
};
for (const [name, rep] of Object.entries(shapes)) {
  const r = run(crlf, rep);
  console.log(`  INFO CRLF reported=${name}: mismatch=${r.mismatches.length} arm=${(r.arms[0]?.match(/arm=\S+/) ?? [""])[0]} pushed=${r.pushed.length} unaccounted=${r.pushed[0]?.info.unaccountedIntended} of intendedLen=${crlf.length} (plan block spans ${planCrlf.length})`);
  // The LF twin has no \r for the engine to transform, so the SAME transform is the identity on it.
  const twin = run(lf, rep.length === crlf.length ? lf : lf);
  check(`LF twin under the same transform (${name}): no notice`, twin.arms.length === 0 && twin.pushed.length === 0);
}
const lone = run(crlf, shapes["\\r -> \\n (so \\n\\n)"]);
check("CRLF whose engine report maps each \\r to \\n (\\n\\n) IS a real, loud mismatch (arm fallback-unrecognized, pushed)", lone.arms.length === 1 && /arm=fallback-unrecognized/.test(lone.arms[0]) && lone.pushed.length === 1);
const claim = run(crlf, shapes["\\r\\n -> \\n (the card's claim)"]);
check("CRLF reported as LF (the card's mechanism): matcher already treats it as benign -> NO notice", claim.arms.length === 0 && claim.pushed.length === 0);

// --- which reported shape yields unaccountedIntended == whole kickoff (prefix = suffix = 0)?
const wrapped = `[Pasted text #1 +${lf.split("\n").length} lines]`;
const zero = run(crlf, wrapped);
console.log(`  INFO CRLF reported=bare paste placeholder: arm=${(zero.arms[0]?.match(/arm=\S+/) ?? [""])[0]} pushed=${zero.pushed.length} unaccounted=${zero.pushed[0]?.info.unaccountedIntended}`);

// --- THE REAL SHAPE (card e1c157ad, measured on the live specimens): the engine's paste composer wraps the multi-line
// kickoff in `\n\n<pasted_content id="ID">\n…\n</pasted_content id="ID">\n` AND reports the body WITHOUT its `\r`s.
// The wrap alone is recognised (58 chars of framing); a CR-bearing body is no longer byte-equal to `intended`, so the
// recogniser declines and lenDelta = 58 - (CR count). 38 CRs => lenDelta=20, the specimen figure.
const wrapOf = (s, id = "824e") => `\n\n<pasted_content id="${id}">\n${s}\n</pasted_content id="${id}">\n`;
const engineReport = (s) => wrapOf(s.replace(/\r/g, "").trimEnd());
const wrapCtl = run(lf.trimEnd(), engineReport(lf));
check("wrap of an LF kickoff: recognised, NO arm and NO push (control)", wrapCtl.arms.length === 0 && wrapCtl.pushed.length === 0);
const crlfWrap = run(crlf.trimEnd(), engineReport(crlf));
check("wrap of a CRLF kickoff (engine drops the \\r): NOT recognised -> fallback-unrecognized + push", /arm=fallback-unrecognized/.test(crlfWrap.arms[0] ?? "") && crlfWrap.pushed.length === 1);
const crCount = (crlf.match(/\r/g) ?? []).length;
check(`that mismatch reports lenDelta = 58 - ${crCount} CRs`, new RegExp(`lenDelta=${58 - crCount}\\b`).test(crlfWrap.mismatches[0] ?? ""));
const small = "a\r\n".repeat(38) + "tail";
const smallRun = run(small, engineReport(small));
check("38 CRs => lenDelta=20 (the Ghetto specimen figure)", /lenDelta=20 divergesAtChar=0/.test(smallRun.mismatches[0] ?? ""));

// --- THE FIX: the real resolver emits an LF block for a CRLF plan file, so the wrap is recognised like the LF twin's.
const { execFileSync } = await import("node:child_process");
const { resolveCurrentPlanBlock } = await import("../dist/sessions/current-plan.js");
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crlf-repo-"));
const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
git("init", "-q");
fs.writeFileSync(path.join(repo, "plan-crlf.md"), planCrlf);
fs.writeFileSync(path.join(repo, "plan-lf.md"), planLf);
fs.writeFileSync(path.join(repo, "plan-cr.md"), planLf.replace(/\n/g, "\r"));
git("add", "-A"); git("commit", "-q", "-m", "init");
const proj = (rel) => ({ id: "pCrlf", name: "C", repoPath: repo, vaultPath: repo, repos: [], config: { orchestration: { kickoffPlanFile: rel } }, createdAt: new Date().toISOString(), archivedAt: null });
const bCrlf = await resolveCurrentPlanBlock(proj("plan-crlf.md"));
const bLf = await resolveCurrentPlanBlock(proj("plan-lf.md"));
const bCr = await resolveCurrentPlanBlock(proj("plan-cr.md"));
check("resolver: a CRLF plan file's block carries no \\r", bCrlf !== null && !bCrlf.includes("\r"));
const stampless = (b) => b.replace(/^\[loom:current-plan [^\]]*\]/, "");
check("resolver: CRLF block == its LF twin (stamp aside)", stampless(bCrlf) === stampless(bLf));
check("resolver: a lone-\\r (classic Mac) plan file is normalized too", bCr !== null && !bCr.includes("\r") && stampless(bCr) === stampless(bLf));
const fixedKick = `${brief}\n\n${bCrlf}${digest}`;
const fixed = run(fixedKick.trimEnd(), engineReport(fixedKick));
check("kickoff carrying the resolver's block for a CRLF plan: engine wrap recognised, NO arm and NO push", fixed.arms.length === 0 && fixed.pushed.length === 0);

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
