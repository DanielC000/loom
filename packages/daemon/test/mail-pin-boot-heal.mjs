import "./_guard.mjs";
// Card 240e97c7 — the one-time boot pass (Db.healMailPinsOnce) that clamps mail pins the pre-86102d1e race left wider
// than the agent's current profile. Real Db only; CLAUDE-FREE, NETWORK-FREE. Does NOT cover the index.ts call site.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("mailpinheal-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { checkSendGrant } = await import("../dist/mail/sendGrant.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`); if (!cond) failures++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const F = (p) => ({ account: "imap:a@b.test", path: p });
const G = (over = {}) => checkSendGrant({ connectionId: "conn-1", mode: "send", recipients: { addresses: ["alice@example.test"], domains: [] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5, ...over }).grant;
const WIDE = { folders: [F("INBOX"), F("Secret")], send: G() };
const NARROW = { folders: [F("INBOX")], send: G({ mode: "draft", maxPerHour: 4 }) };

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p", name: "P", repoPath: "/nowhere", vaultPath: "/nowhere", config: {}, createdAt: now, archivedAt: null });
let n = 0;
const profile = (id, mailAccess) => db.insertProfile({ id, name: id, role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, mailAccess });
const agent = (id, profileId) => db.insertAgent({ id, projectId: "p", name: id, startupPrompt: "X", position: ++n, profileId });
/** A row whose stored pin is exactly `raw`, bypassing the insert clamp (as the old race did). */
const row = (id, agentId, raw, over = {}) => {
  db.insertSession({ id, projectId: "p", agentId, engineSessionId: null, title: null, cwd: "/nowhere", processState: "exited", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", gen: 0, ...over });
  db.db.prepare("UPDATE sessions SET mail_access = ? WHERE id = ?").run(typeof raw === "string" || raw === null ? raw : JSON.stringify(raw), id);
};
const pin = (id) => db.getSession(id)?.mailAccess ?? null;
const events = () => db.db.prepare("SELECT manager_session_id AS m, worker_session_id AS w, detail_json AS d FROM orchestration_events WHERE kind = 'mail_pin_clamped'").all();
const eventFor = (id) => events().filter((e) => e.w === id);
const marker = () => db.getMeta("mail_pin_profile_ceiling_heal_done");

profile("narrow", NARROW);
profile("wide", WIDE);
profile("corrupt", WIDE);
for (const [a, p] of [["a-narrow", "narrow"], ["a-wide", "wide"], ["a-corrupt", "corrupt"], ["a-unbound", null], ["a-dangling", "nope"]]) agent(a, p);

// Order matters: the throwing and failing rows come FIRST, so later rows prove the pass went on.
row("s-corrupt", "a-corrupt", WIDE);
row("s-writefail", "a-narrow", WIDE);
row("s-wide-exited", "a-narrow", WIDE, { parentSessionId: "mgr-x" });
row("s-wide-live", "a-narrow", WIDE, { processState: "live" });
row("s-wide-dead", "a-narrow", WIDE, { resumability: "dead" });
row("s-within", "a-wide", NARROW);
row("s-equal", "a-wide", WIDE);
row("s-unbound", "a-unbound", WIDE);
row("s-dangling", "a-dangling", WIDE);
row("s-badjson", "a-wide", "{corrupt");
row("s-none", "a-wide", null);

db.db.prepare("UPDATE profiles SET allow_delta = '{corrupt' WHERE id = 'corrupt'").run();
db.db.exec("CREATE TRIGGER heal_fail BEFORE UPDATE OF mail_access ON sessions WHEN old.id = 's-writefail' BEGIN SELECT RAISE(ABORT, 'injected'); END");
let threw = false;
try { db.getProfile("corrupt"); } catch { threw = true; }
check("(precondition) getProfile throws on the corrupted profile", threw);
check("(precondition) every doomed row really is wider than its profile", eq(pin("s-wide-exited"), WIDE) && eq(pin("s-writefail"), WIDE) && eq(pin("s-corrupt"), WIDE));

const first = db.healMailPinsOnce();
check("(1) the pass reports 6 clamped and 1 failed", eq(first, { changed: 6, failed: 1 }), first);
check("(1) a throwing profile lookup CLEARS that row (fail closed)", pin("s-corrupt") === null, pin("s-corrupt"));
for (const id of ["s-wide-exited", "s-wide-live", "s-wide-dead"]) check(`(1) ${id} is narrowed to pin ∩ profile`, eq(pin(id), NARROW), pin(id));
check("(1) an unbound agent's row loses the grant", pin("s-unbound") === null);
check("(1) a dangling profile id's row loses the grant", pin("s-dangling") === null);
check("(1) a row already within a WIDER profile is not widened", eq(pin("s-within"), NARROW) && eventFor("s-within").length === 0, pin("s-within"));
check("(1) a row equal to its profile is untouched", eq(pin("s-equal"), WIDE) && eventFor("s-equal").length === 0);
check("(1) a malformed row already reads as no grant: left alone, no event", pin("s-badjson") === null && eventFor("s-badjson").length === 0);
check("(1) the row whose write failed keeps its pin and files no event", eq(pin("s-writefail"), WIDE) && eventFor("s-writefail").length === 0);
check("(1) a failed row leaves the one-time marker unstamped", marker() === undefined);
check("(1) one event per clamped row", events().length === 6, events().length);
const ev = eventFor("s-wide-exited")[0];
check("(1) the event is filed under the parent", ev?.m === "mgr-x", ev);
const detail = JSON.parse(ev?.d ?? "{}");
check("(1) the event carries counts and booleans", detail.foldersBefore === 2 && detail.foldersAfter === 1 && detail.sendBefore === true && detail.sendAfter === true, detail);
check("(1) no event carries a folder, account, address or connection", !events().some((e) => /INBOX|Secret|a@b|alice|example\.test|conn-1/.test(e.d)));

db.db.exec("DROP TRIGGER heal_fail");
const second = db.healMailPinsOnce();
check("(2) the next run retries the failed row only", eq(second, { changed: 1, failed: 0 }) && eq(pin("s-writefail"), NARROW), second);
check("(2) a completed pass stamps the marker", marker() !== undefined);
row("s-late", "a-narrow", WIDE);
check("(3) once stamped the pass does not run again", eq(db.healMailPinsOnce(), { changed: 0, failed: 0 }) && eq(pin("s-late"), WIDE));

db.close();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);
