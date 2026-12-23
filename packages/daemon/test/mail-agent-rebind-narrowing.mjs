import "./_guard.mjs";
// Card e961fa6c — rebinding an agent to another profile NARROWS the pinned mail grant on that agent's sessions (read
// folders AND the send grant), never widens it, and the narrowed row is what a live session's mail tools see.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
const home = useOwnLoomHome("mailrebind-");
requireHermeticEnv();

const { makeWorld, mailInput } = await import("./_mail-send-fixture.mjs");
const { checkSendGrant } = await import("../dist/mail/sendGrant.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const ACC = "imap:a@b.test";
const F = (p) => ({ account: ACC, path: p });
const w = makeWorld();
const conn = w.addConnection(null, null);
const other = w.addConnection(null, null);
const G = (over = {}) => checkSendGrant({ connectionId: conn.id, mode: "send", recipients: { addresses: ["alice@example.test"], domains: ["corp.test"] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5, ...over }).grant;
const mkProfile = (id, mailAccess) => w.db.insertProfile({ id, name: id, role: null, description: "", allowDelta: [], skills: null, model: null, icon: null, ...(mailAccess ? { mailAccess } : {}) });
const sessionAccess = (sid) => w.db.getSession(sid)?.mailAccess ?? null; // what the loom-mail router reads per call (index.ts)
const refused = async (fn) => { try { await fn(); return false; } catch { return true; } };
const WIDE = { folders: [F("INBOX"), F("Secret")], send: G() };

mkProfile("pOld", WIDE);
mkProfile("pNarrow", { folders: [F("INBOX")], send: G({ mode: "draft", recipients: { addresses: ["alice@example.test"], domains: [] }, maxPerHour: 4 }) });
mkProfile("pWider", { folders: [F("INBOX"), F("Secret"), F("Extra")], send: G({ anyRecipient: true, recipients: { addresses: [], domains: [] }, maxPerHour: 100, maxPerHourProfile: 500 }) });
mkProfile("pNone");
mkProfile("pOtherConn", { folders: [F("INBOX")], send: G({ connectionId: other.id }) });

// One agent PER scenario (the fixture's addSession shares one agent per profile, which a rebind would drag along).
let pos = 100;
const newAgentSession = (tag, profileId) => {
  const agentId = `ag-${tag}`, sid = `s-${tag}`, now = new Date().toISOString();
  w.db.insertAgent({ id: agentId, projectId: "pm", name: agentId, startupPrompt: "", position: pos++, profileId });
  w.db.insertSession({ id: sid, projectId: "pm", agentId, engineSessionId: null, title: null, cwd: "/r", processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", mailAccess: WIDE });
  return { sid, agentId };
};

// (1) rebind to a NARROWER profile: folders and send both narrow, and a live session's tools are refused at once
{
  const { sid, agentId } = newAgentSession("narrow", "pOld");
  check("(1) precondition: the session pins both folders and the send grant", sessionAccess(sid).folders.length === 2 && sessionAccess(sid).send?.mode === "send");
  w.db.updateAgent(agentId, { profileId: "pNarrow" });
  const a = sessionAccess(sid);
  check("(1) read folders narrow to the new profile's (Secret dropped)", a.folders.length === 1 && a.folders[0].path === "INBOX", a);
  check("(1) the send grant narrows with them (mode send->draft, cap min 10->4, same connection)", a.send?.mode === "draft" && a.send.maxPerHour === 4 && a.send.connectionId === conn.id, a.send);
  check("(1) resolveAllowed on a live session now REFUSES the dropped folder (read from the row, nothing cached)", await refused(() => w.mail.resolveAllowed(sessionAccess(sid), ACC, "Secret")));
  const r = await w.service().send(sid, sessionAccess(sid), mailInput({ to: ["alice@example.test"] }));
  check("(1) the send chokepoint refuses a SEND once the grant is draft-only", r.ok === false && r.outcome === "refused-mode", r);
}

// (2) a send grant whose recipients narrow: a dropped recipient is refused by the chokepoint, mode stays send
{
  mkProfile("pRecip", { folders: [F("INBOX")], send: G({ recipients: { addresses: ["alice@example.test"], domains: [] } }) });
  const { sid, agentId } = newAgentSession("recip", "pOld");
  w.db.updateAgent(agentId, { profileId: "pRecip" });
  const r = await w.service().send(sid, sessionAccess(sid), mailInput({ to: ["bob@corp.test"] }));
  check("(2) a recipient only the OLD profile allowed is refused after the rebind", r.ok === false && r.outcome === "refused-recipient", r);
}

// (3) rebind to an UNBOUND agent (profileId null) or a profile with no mail grant clears the grant
{
  const a = newAgentSession("null", "pOld");
  w.db.updateAgent(a.agentId, { profileId: null });
  check("(3) profileId:null clears the pinned grant", !sessionAccess(a.sid), sessionAccess(a.sid));
  check("(3) …and the tools refuse (no grant)", await refused(() => w.mail.resolveAllowed(sessionAccess(a.sid), ACC, "INBOX")) && (await w.service().send(a.sid, sessionAccess(a.sid), mailInput())).outcome === "refused-no-grant");
  mkProfile("pOld2", WIDE);
  const b = newAgentSession("none", "pOld2");
  w.db.updateAgent(b.agentId, { profileId: "pNone" });
  check("(3) a profile with no mailAccess clears the grant", !sessionAccess(b.sid), sessionAccess(b.sid));
  mkProfile("pOld3", WIDE);
  const c = newAgentSession("dangling", "pOld3");
  w.db.updateAgent(c.agentId, { profileId: "no-such-profile" });
  check("(3) a dangling profile id clears the grant (fail closed)", !sessionAccess(c.sid), sessionAccess(c.sid));
  mkProfile("pOld4", WIDE);
  const d = newAgentSession("otherconn", "pOld4");
  w.db.updateAgent(d.agentId, { profileId: "pOtherConn" });
  check("(3) a profile granting send on ANOTHER connection drops the pinned send grant (folders still intersect)", sessionAccess(d.sid)?.send === undefined && sessionAccess(d.sid)?.folders.length === 1, sessionAccess(d.sid));
}

// (4) NO WIDENING: a new profile with a wider grant leaves the pin exactly as narrow as it was
{
  mkProfile("pOldW", { folders: [F("INBOX")], send: G({ mode: "draft", maxPerHour: 6, recipients: { addresses: ["alice@example.test"], domains: [] } }) });
  const { sid, agentId } = newAgentSession("wide", "pOldW");
  w.db.db.prepare("UPDATE sessions SET mail_access = ? WHERE id = ?").run(JSON.stringify({ folders: [F("INBOX")], send: G({ mode: "draft", maxPerHour: 6, recipients: { addresses: ["alice@example.test"], domains: [] } }) }), sid);
  const before = JSON.stringify(sessionAccess(sid));
  w.db.updateAgent(agentId, { profileId: "pWider" });
  const a = sessionAccess(sid);
  check("(4) a WIDER new profile (extra folders, send, anyRecipient, higher caps) never widens the pin", JSON.stringify(a) === before && !a.send.anyRecipient && a.send.mode === "draft" && a.send.maxPerHour === 6, a);
}

// (5) later edits of the OLD profile no longer matter, and an edit of the NEW profile now narrows the rebound session
{
  mkProfile("pOldE", WIDE);
  mkProfile("pNewE", { folders: [F("INBOX"), F("Secret")], send: G() });
  const { sid, agentId } = newAgentSession("edit", "pOldE");
  w.db.updateAgent(agentId, { profileId: "pNewE" });
  w.db.updateProfile("pNewE", { mailAccess: { folders: [F("INBOX")] } });
  check("(5) an edit of the NEW profile narrows the rebound agent's session (it keys on the current binding)", sessionAccess(sid).folders.length === 1 && sessionAccess(sid).send === undefined, sessionAccess(sid));
}

// (6) a patch with no profileId leaves pins alone; a same-profile rewrite is a no-op; an unrelated agent is untouched
{
  mkProfile("pKeep", WIDE);
  const keep = newAgentSession("keep", "pKeep");
  const bystander = newAgentSession("bystander", "pOld");
  const before = JSON.stringify(sessionAccess(keep.sid));
  w.db.updateAgent(keep.agentId, { name: "renamed" });
  w.db.updateAgent(keep.agentId, { profileId: "pKeep" });
  check("(6) a rename and a same-profile rewrite change no pinned row", JSON.stringify(sessionAccess(keep.sid)) === before);
  const bystanderBefore = JSON.stringify(sessionAccess(bystander.sid));
  w.db.updateAgent(keep.agentId, { profileId: null });
  check("(6) (control) the rebound agent's own pin IS cleared", !sessionAccess(keep.sid));
  check("(6) a rebind of one agent leaves ANOTHER agent's session untouched", JSON.stringify(sessionAccess(bystander.sid)) === bystanderBefore && sessionAccess(bystander.sid).folders.length === 2, sessionAccess(bystander.sid));
}

// (7) an exited (non-live) session is narrowed too: a resume reads the pinned row
{
  mkProfile("pOldX", WIDE);
  const { sid, agentId } = newAgentSession("exited", "pOldX");
  w.db.db.prepare("UPDATE sessions SET process_state = 'exited' WHERE id = ?").run(sid);
  w.db.updateAgent(agentId, { profileId: "pNarrow" });
  check("(7) an EXITED session of the rebound agent is narrowed as well", sessionAccess(sid).folders.length === 1, sessionAccess(sid));
}

// (8) ATOMICITY + notify-after-commit, on the REAL updateAgent. The seams are runtime instance overrides (`private` is
// TypeScript-only): a counter on notifySessionChanged, and a throwing narrowSessionMailAccessForAgent.
{
  const notified = [];
  const realNotify = w.db.notifySessionChanged.bind(w.db);
  w.db.notifySessionChanged = (sid) => { notified.push(sid); return realNotify(sid); };
  const profileOf = (agentId) => w.db.getAgent(agentId)?.profileId ?? null;

  // (8a) throw between the profile_id write and the end of the narrowing: the WHOLE update rolls back, nothing notifies
  mkProfile("pOldT", WIDE);
  const t = newAgentSession("txn", "pOldT");
  const pinBefore = JSON.stringify(sessionAccess(t.sid));
  const realNarrow = w.db.narrowSessionMailAccessForAgent.bind(w.db);
  w.db.narrowSessionMailAccessForAgent = () => { throw new Error("injected failure after the profile_id write"); };
  let threw = false;
  notified.length = 0; // the session insert above notified; count only what the failing update does
  try { w.db.updateAgent(t.agentId, { profileId: "pNarrow" }); } catch { threw = true; }
  w.db.narrowSessionMailAccessForAgent = realNarrow;
  check("(8a) updateAgent propagates the narrowing failure", threw);
  check("(8a) agents.profile_id is UNCHANGED (the write rolled back with the failed narrowing)", profileOf(t.agentId) === "pOldT", profileOf(t.agentId));
  check("(8a) the session's pin is unchanged", JSON.stringify(sessionAccess(t.sid)) === pinBefore);
  check("(8a) NO notifySessionChanged fired for the failed update", notified.length === 0, notified);

  // (8b) happy path: exactly the changed session ids notify, after the commit; an unchanged sibling and a bystander do not
  mkProfile("pOldH", WIDE);
  const h = newAgentSession("happy", "pOldH");
  const sibling = "s-happy-already-narrow";
  const now = new Date().toISOString();
  w.db.insertSession({ id: sibling, projectId: "pm", agentId: h.agentId, engineSessionId: null, title: null, cwd: "/r", processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", mailAccess: w.db.getProfile("pNarrow").mailAccess });
  const bystander = newAgentSession("happy-bystander", "pOldH");
  notified.length = 0;
  let committedAtNotify = null;
  w.db.notifySessionChanged = (sid) => { committedAtNotify = w.db.db.inTransaction === false; notified.push(sid); return realNotify(sid); };
  w.db.updateAgent(h.agentId, { profileId: "pNarrow" });
  check("(8b) notify fires for exactly the narrowed session, not the already-narrow sibling or the bystander", notified.length === 1 && notified[0] === h.sid, notified);
  check("(8b) …and only AFTER the transaction committed", committedAtNotify === true, committedAtNotify);
  check("(8b) (control) the bystander's pin was left wide", sessionAccess(bystander.sid).folders.length === 2);
  w.db.notifySessionChanged = realNotify;
}

w.db.close();
await finishAndExit(failures);
