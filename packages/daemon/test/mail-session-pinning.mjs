import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// loom-mail (card dd0f334b) — the allowlist is PINNED on the session row at spawn and only a human re-pin moves it:
//   (1) a fresh spawn under a profile with mailAccess pins it on the session row; a profile WITHOUT it pins nothing;
//   (2) forcePlain (ignores the profile) pins nothing;
//   (3) editing the profile afterwards does NOT change an already-spawned session (frozen across the edit);
//   (4) GET grant-drift reports mailAccess as COUNTS ONLY (never an account/folder name) + firstTimeGrant;
//   (5) POST repin-grants applies the new allowlist and the drift is gone; revoking the profile's mail then
//       re-pinning REVOKES it on the row.
// DETERMINISTIC + CLAUDE-FREE + NETWORK-FREE: real Db, real SessionService on a fake pty seam, real buildServer
// through app.inject (same hermetic shape as grant-drift-route.mjs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-mailpin-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { buildServer } = await import("../dist/gateway/server.js");

const repo = path.join(os.tmpdir(), `loom-mailpin-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# mail-pin\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=mp@loom -c user.name=mp");

const ACCT = "imap:alice@imap.example.test";
const F = (p) => ({ account: ACCT, path: p });
const MAIL2 = { folders: [F("INBOX"), F("INBOX/Receipts")] };
const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "pM", name: "M", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
const mkProfile = (id, extra) => db.insertProfile({ id, name: id, role: null, description: "", allowDelta: [], skills: null, model: null, icon: null, ...extra });
mkProfile("profMail", { mailAccess: MAIL2 });
mkProfile("profNoMail", {});
db.insertAgent({ id: "agentMail", projectId: "pM", name: "Reader", startupPrompt: "", position: 0, profileId: "profMail" });
db.insertAgent({ id: "agentNo", projectId: "pM", name: "Plain", startupPrompt: "", position: 1, profileId: "profNoMail" });

class SeamHost extends createSeamHost(PtyHost) { isAlive() { return false; } }
const host = new SeamHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
const svc = new SessionService(db, host, new OrchestrationControl());

// ---- (1)/(2) spawn pins
const withMail = svc.startNew("agentMail");
check("(1) a fresh spawn under a profile with mailAccess PINS it on the returned session", JSON.stringify(withMail.mailAccess) === JSON.stringify(MAIL2), withMail.mailAccess);
check("(1) …and on the persisted row", JSON.stringify(db.getSession(withMail.id)?.mailAccess) === JSON.stringify(MAIL2));
const noMail = svc.startNew("agentNo");
check("(1) a profile WITHOUT mailAccess pins nothing", !noMail.mailAccess && !db.getSession(noMail.id)?.mailAccess);
const plain = svc.startNew("agentMail", { forcePlain: true });
check("(2) forcePlain ignores the profile ⇒ no mail pinned", !plain.mailAccess && !db.getSession(plain.id)?.mailAccess, plain.mailAccess);

// ---- (3) a profile edit NARROWS a live session at once and NEVER widens it
mkProfile("profOther", { mailAccess: MAIL2 });
db.insertAgent({ id: "agentOther", projectId: "pM", name: "Other", startupPrompt: "", position: 2, profileId: "profOther" });
const otherSess = svc.startNew("agentOther");
const pinned = (id) => db.getSession(id)?.mailAccess ?? null;
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
db.updateProfile("profMail", { mailAccess: { folders: [F("INBOX")] } });
check("(3) NARROWING the profile takes effect on the already-spawned session AT ONCE (2 → 1 folder)", eq(pinned(withMail.id), { folders: [F("INBOX")] }), pinned(withMail.id));
check("(3) …a session under a DIFFERENT profile is untouched", eq(pinned(otherSess.id), MAIL2), pinned(otherSess.id));
const second = svc.startNew("agentMail");
check("(3) …and a NEW spawn picks up the edited allowlist", eq(second.mailAccess, { folders: [F("INBOX")] }));
db.updateProfile("profMail", { mailAccess: { folders: [F("INBOX"), F("INBOX/Receipts"), F("Secret")] } });
check("(3) WIDENING the profile (adding folders) does NOT widen the live session (still 1 folder)", eq(pinned(withMail.id), { folders: [F("INBOX")] }) && eq(pinned(second.id), { folders: [F("INBOX")] }), [pinned(withMail.id), pinned(second.id)]);
const third = svc.startNew("agentMail");
check("(3) …a spawn AFTER the widening gets the wider grant", eq(third.mailAccess, { folders: [F("INBOX"), F("INBOX/Receipts"), F("Secret")] }));
db.updateProfile("profMail", { mailAccess: { folders: [F("Secret"), F("Elsewhere")] } });
check("(3) SWAPPING folders keeps only the intersection: a session never GAINS a folder via an edit", pinned(withMail.id) === null && eq(pinned(third.id), { folders: [F("Secret")] }), [pinned(withMail.id), pinned(third.id)]);
db.updateProfile("profMail", { mailAccess: null });
check("(3) CLEARING the profile's mailAccess clears every live session pinned under it", pinned(third.id) === null && pinned(second.id) === null);
check("(3) …the other profile's session still holds its grant", eq(pinned(otherSess.id), MAIL2));
db.updateProfile("profOther", { description: "unrelated edit" });
check("(3) an edit that does not touch mailAccess changes no pinned row", eq(pinned(otherSess.id), MAIL2));
db.deleteProfile("profOther");
check("(3) DELETING the profile revokes the mail pinned under it", pinned(otherSess.id) === null, pinned(otherSess.id));
db.updateProfile("profMail", { mailAccess: { folders: [F("INBOX")] } }); // the state the drift/repin section below expects

// ---- (3b) FORK and RECYCLE carry the source's PINNED allowlist (never re-resolved from the profile, never dropped),
// clamped to the profile at insert (card 86102d1e)
{
  const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
  const engId = "fork0src-0000-4000-8000-000000000000";
  const ONE = { folders: [F("INBOX")] };
  const src = (id, extra) => db.insertSession({ id, projectId: "pM", agentId: "agentMail", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", parentSessionId: null, ...extra });
  const forkSrc = (id, eng, mailAccess) => {
    src(id, { engineSessionId: eng, processState: "exited", mailAccess });
    const tpath = engineTranscriptPath(repo, eng);
    fs.mkdirSync(path.dirname(tpath), { recursive: true });
    fs.writeFileSync(tpath, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
  };
  // Carry vs re-resolve: the profile grants MAIL2 (wider than the source's pin) — a re-resolve would give MAIL2.
  db.updateProfile("profMail", { mailAccess: MAIL2 });
  forkSrc("s-fork-src", engId, ONE);
  const forked = svc.forkSession("s-fork-src");
  check("(3b) a FORK inherits the source's pinned allowlist", eq(forked.mailAccess, ONE) && eq(pinned(forked.id), ONE), pinned(forked.id));
  src("s-rec-mgr", { mailAccess: ONE });
  const succ = await svc.recycleManager("s-rec-mgr", "CONTINUE");
  check("(3b) a recycled MANAGER's successor carries the predecessor's pinned allowlist", succ.id !== "s-rec-mgr" && eq(pinned(succ.id), ONE), pinned(succ.id));
  // Changed by card 86102d1e: these asserted that a source row WIDER than the profile ({INBOX}) was carried as-is.
  // The profile is now enforced as the ceiling at insert, so the carried pin is the intersection. The over-wide
  // source rows are forced with the re-pin write, which does not clamp (no product path produces one).
  forkSrc("s-fork-wide", "fork0wid-0000-4000-8000-000000000000", MAIL2);
  src("s-rec-wide", { mailAccess: MAIL2 });
  db.updateProfile("profMail", { mailAccess: ONE });
  for (const id of ["s-fork-wide", "s-rec-wide"]) db.setSessionCapabilitySurface(id, { mailAccess: MAIL2 });
  const forkedWide = svc.forkSession("s-fork-wide");
  check("(3b) a FORK of an over-wide row is clamped to the profile", eq(forkedWide.mailAccess, ONE) && eq(pinned(forkedWide.id), ONE), pinned(forkedWide.id));
  const succWide = await svc.recycleManager("s-rec-wide", "CONTINUE");
  check("(3b) a recycled MANAGER's successor of an over-wide row is clamped to the profile", eq(pinned(succWide.id), ONE), pinned(succWide.id));
  db.insertSession({ id: "s-nomail-mgr", projectId: "pM", agentId: "agentMail", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", parentSessionId: null });
  const succ2 = await svc.recycleManager("s-nomail-mgr", "CONTINUE");
  check("(3b) negative control: a recycle of a session pinned NOTHING does not mint a grant from the profile", pinned(succ2.id) === null, pinned(succ2.id));
}

// ---- (4)/(5) drift + repin (manager row, live) through the real routes
db.insertSession({ id: "s-mgr", projectId: "pM", agentId: "agentMail", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", parentSessionId: null });
// Card 86102d1e: the insert now clamps to the profile ({INBOX}), so the over-wide drift shape is forced with the re-pin write.
db.setSessionCapabilitySurface("s-mgr", { mailAccess: MAIL2 });
const stub = {};
const app = await buildServer({
  db, pty: stub, sessions: svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub,
  setupMcp: stub, runMcp: stub, mailMcp: stub, mailService: stub, control: stub, usageStatus: stub, requestShutdown: () => {},
});
try {
  const drift = async () => { const r = await app.inject({ method: "GET", url: "/api/sessions/s-mgr/grant-drift" }); return { code: r.statusCode, raw: r.payload, body: JSON.parse(r.payload) }; };
  const d1 = await drift();
  check("(4) the profile now grants 1 folder but the session pinned 2 ⇒ drifted, mailAccess 2 → 1 (a narrowing)", d1.code === 200 && d1.body.drifted === true && d1.body.mailAccess?.pinned === 2 && d1.body.mailAccess?.current === 1, d1.body);
  check("(4) a NARROWING is not a firstTimeGrant", d1.body.firstTimeGrant === false);
  check("(4) COUNTS ONLY — no account or folder name anywhere in the drift body", !/alice|imap\.example|INBOX|Receipts/.test(d1.raw), d1.raw);
  const post = await app.inject({ method: "POST", url: "/api/sessions/s-mgr/repin-grants" });
  check("(5) POST repin-grants → 200", post.statusCode === 200, post.payload.slice(0, 200));
  check("(5) the pinned allowlist now equals the profile's (1 folder)", JSON.stringify(db.getSession("s-mgr")?.mailAccess) === JSON.stringify({ folders: [F("INBOX")] }));
  check("(5) the drift is gone", (await drift()).body.drifted === false);
  // a first-time grant: session pinned none, profile grants some
  db.insertSession({ id: "s-bare", projectId: "pM", agentId: "agentMail", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", parentSessionId: null });
  const bare = await (async () => { const r = await app.inject({ method: "GET", url: "/api/sessions/s-bare/grant-drift" }); return JSON.parse(r.payload); })();
  check("(4) pinned 0 / profile grants 1 ⇒ firstTimeGrant (the tool surface appears only after a resume)", bare.mailAccess?.pinned === 0 && bare.mailAccess?.current === 1 && bare.firstTimeGrant === true, bare);
  // revoke
  db.updateProfile("profMail", { mailAccess: null });
  const rev = await app.inject({ method: "POST", url: "/api/sessions/s-mgr/repin-grants" });
  check("(5) revoking the profile's mail then re-pinning REVOKES the pinned allowlist on the row", rev.statusCode === 200 && !db.getSession("s-mgr")?.mailAccess, db.getSession("s-mgr")?.mailAccess);
} finally {
  try { await app.close(); } catch { /* ignore */ }
}

cleanupPathSync(tmpHome);
cleanupPathSync(repo);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
