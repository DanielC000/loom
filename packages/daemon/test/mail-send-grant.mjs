import "./_guard.mjs";
// Card 20eee6b2 (phase 2b) — the `Profile.mailAccess.send` GRANT: its strict shape (anyRecipient is an explicit
// true, never inferred), human-only (the agent profile writers reject mailAccess), the REST binding check (the
// connection must exist and be a mail connection), the DB round trip (a send-only grant has no folders), the
// codex refusal, LIVE NARROWING of already-pinned sessions (never a widening), and the additive ledger table.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import path from "node:path";
const home = useOwnLoomHome("mailsend-grant-");
requireHermeticEnv();

const { checkSendGrant, narrowSendGrant, recipientAllowed } = await import("../dist/mail/sendGrant.js");
const { validateProfile } = await import("../dist/profiles/validate.js");
const { makeWorld, GRANT } = await import("./_mail-send-fixture.mjs");
const { buildServer } = await import("../dist/gateway/server.js");
const { Db } = await import("../dist/db.js");
const { hasMailGrant } = await import("@loom/shared");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const base = (over = {}) => ({ connectionId: "c1", mode: "send", recipients: { addresses: ["Alice@EXAMPLE.test"], domains: ["Corp.TEST"] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5, ...over });

// (1) shape
{
  const ok = checkSendGrant(base());
  check("(1) a valid grant passes and is NORMALISED (domain lower-cased, local part case kept, domains lower-cased)", ok.ok && ok.grant.recipients.addresses[0] === "Alice@example.test" && ok.grant.recipients.domains[0] === "corp.test", ok);
  const bad = [
    ["send mode with NO recipient entry and no anyRecipient (never inferred from empty lists)", base({ recipients: { addresses: [], domains: [] } })],
    ["an unknown key", base({ bcc: true })],
    ["a wrong mode", base({ mode: "reply" })],
    ["anyRecipient as a string", base({ anyRecipient: "true" })],
    ["a domain with a wildcard", base({ recipients: { addresses: [], domains: ["*.corp.test"] } })],
    ["a domain with an @", base({ recipients: { addresses: [], domains: ["@corp.test"] } })],
    ["an invalid address entry", base({ recipients: { addresses: ["not an address"], domains: [] } })],
    ["a quoted-pair address entry", base({ recipients: { addresses: ["a\\@b@c.test"], domains: [] } })],
    ["maxPerHour 0", base({ maxPerHour: 0 })],
    ["maxPerHour above the ceiling", base({ maxPerHour: 101 })],
    ["maxRecipientsPerMail above the ceiling", base({ maxRecipientsPerMail: 21 })],
    ["a non-integer cap", base({ maxPerHourProfile: 2.5 })],
    ["a missing connectionId", base({ connectionId: "" })],
  ];
  for (const [label, g] of bad) check(`(1) ${label} is rejected`, checkSendGrant(g).ok === false, g);
  check("(1) draft mode needs no recipient list", checkSendGrant(base({ mode: "draft", recipients: { addresses: [], domains: [] } })).ok === true);
  check("(1) anyRecipient:true alone satisfies send mode", checkSendGrant(base({ recipients: { addresses: [], domains: [] }, anyRecipient: true })).ok === true);
  check("(1) (negative control) the same grant without the explicit flag is the rejected case above", checkSendGrant(base({ recipients: { addresses: [], domains: [] } })).ok === false);
  const g = checkSendGrant(base()).grant;
  check("(1) recipientAllowed: exact normalised address, exact domain, nothing else", recipientAllowed(g, "Alice@example.test") && !recipientAllowed(g, "alice@example.test") && recipientAllowed(g, "x@corp.test") && !recipientAllowed(g, "x@sub.corp.test"));
}

// (2) narrowing is intersection, never a widening
{
  const pin = checkSendGrant(base({ recipients: { addresses: ["a@x.test", "b@x.test"], domains: ["corp.test"] }, maxPerHour: 8, maxPerHourProfile: 20, maxRecipientsPerMail: 4 })).grant;
  const prof = (over) => checkSendGrant(base({ recipients: { addresses: ["a@x.test"], domains: [] }, ...over })).grant;
  check("(2) profile grant gone -> nothing left", narrowSendGrant(pin, undefined) === undefined);
  check("(2) a different connection drops the grant (a different authority is not a narrowing)", narrowSendGrant(pin, prof({ connectionId: "c2" })) === undefined);
  const n = narrowSendGrant(pin, prof({ maxPerHour: 3 }));
  check("(2) recipients intersect (b@x.test and corp.test fall away), caps take the minimum", JSON.stringify(n.recipients) === JSON.stringify({ addresses: ["a@x.test"], domains: [] }) && n.maxPerHour === 3 && n.maxPerHourProfile === 20 && n.maxRecipientsPerMail === 4, n);
  const wide = narrowSendGrant(pin, prof({ maxPerHour: 100, maxPerHourProfile: 500, maxRecipientsPerMail: 20 }));
  check("(2) a profile RAISING the caps never raises a pinned session's caps", wide.maxPerHour === 8 && wide.maxPerHourProfile === 20 && wide.maxRecipientsPerMail === 4);
  const toSend = narrowSendGrant(checkSendGrant(base({ mode: "draft" })).grant, prof({}));
  check("(2) draft pinned + profile now send: stays draft (never widened to send)", toSend.mode === "draft");
  const toDraft = narrowSendGrant(pin, prof({ mode: "draft" }));
  check("(2) send pinned + profile now draft: narrowed to draft", toDraft.mode === "draft");
  check("(2) send→draft intersects the recipient lists too", JSON.stringify(toDraft.recipients) === JSON.stringify({ addresses: ["a@x.test"], domains: [] }), toDraft);
  const anyToDraft = narrowSendGrant(checkSendGrant(base({ anyRecipient: true })).grant, prof({ mode: "draft" }));
  check("(2) pinned anyRecipient + profile now draft with a list: no longer anyone", !anyToDraft.anyRecipient && anyToDraft.mode === "draft" && JSON.stringify(anyToDraft.recipients) === JSON.stringify({ addresses: ["a@x.test"], domains: [] }), anyToDraft);
  const emptyDraft = narrowSendGrant(pin, prof({ mode: "draft", recipients: { addresses: ["zzz@y.test"], domains: [] } }));
  check("(2) send→draft with nothing in common keeps a draft grant naming nobody", emptyDraft?.mode === "draft" && !emptyDraft.anyRecipient && emptyDraft.recipients.addresses.length === 0 && emptyDraft.recipients.domains.length === 0, emptyDraft);
  const anyPinned = checkSendGrant(base({ anyRecipient: true })).grant;
  const fromAny = narrowSendGrant(anyPinned, prof({}));
  check("(2) pinned anyRecipient + profile lists only a@x.test: narrowed to that list, no longer anyone", !fromAny.anyRecipient && JSON.stringify(fromAny.recipients) === JSON.stringify({ addresses: ["a@x.test"], domains: [] }), fromAny);
  const toAny = narrowSendGrant(pin, checkSendGrant(base({ anyRecipient: true })).grant);
  check("(2) pinned list + profile now anyRecipient: stays the pinned list (never widened to anyone)", !toAny.anyRecipient && toAny.recipients.addresses.length === 2, toAny);
  check("(2) an intersection that leaves send mode with no recipient at all drops the grant", narrowSendGrant(pin, prof({ recipients: { addresses: ["zzz@y.test"], domains: [] } })) === undefined);
}

// (3) profile validator: send rides mailAccess, normalised; codex refused; unknown shapes rejected
{
  const p = (mailAccess, extra = {}) => validateProfile({ name: "p", role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, mailAccess, ...extra });
  const v = p({ folders: [], send: base() });
  check("(3) a send-only grant (no folders) is a valid Profile and is stored normalised", v.ok && v.value.mailAccess.send.recipients.addresses[0] === "Alice@example.test" && v.value.mailAccess.folders.length === 0, v);
  const bad = p({ folders: [], send: base({ recipients: { addresses: [], domains: [] } }) });
  check("(3) an invalid send grant fails the Profile with the specific reason", bad.ok === false && /anyRecipient/.test(bad.error), bad);
  const codex = p({ folders: [], send: base() }, { harness: "codex" });
  check("(3) a codex-harness profile cannot carry a send grant (loom-mail is mounted for claude only)", codex.ok === false && /codex/i.test(codex.error), codex);
  check("(3) mailAccess:null clears it", p(null).ok && p(null).value.mailAccess === null);
  check("(3) an unknown key on mailAccess is rejected", p({ folders: [], sendd: {} }).ok === false);
  check("(3) hasMailGrant: folders OR send; neither is no grant", hasMailGrant({ folders: [], send: base() }) && hasMailGrant({ folders: [{}] }) && !hasMailGrant({ folders: [] }) && !hasMailGrant(null));
}

// (4) DB round trip + live narrowing of pinned sessions
{
  const w = makeWorld();
  const c1 = w.addConnection(null, null), c2 = w.addConnection(null, null);
  const G = (over = {}) => checkSendGrant(base({ connectionId: c1.id, ...over })).grant;
  w.db.insertProfile({ id: "pN", name: "pN", role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, mailAccess: { folders: [], send: G() } });
  const stored = w.db.getProfile("pN").mailAccess;
  check("(4) a send-only grant round-trips through the profiles table (folders empty)", stored.folders.length === 0 && stored.send.connectionId === c1.id && stored.send.mode === "send", stored);
  const s1 = w.addSession("n1", "pN", { folders: [], send: G() });
  const s2 = w.addSession("n2", "pN", { folders: [], send: G({ maxPerHour: 4 }) });
  check("(4) the session row pins the send grant", w.db.getSession(s1).mailAccess.send?.maxPerHour === 10);
  w.db.updateProfile("pN", { mailAccess: { folders: [], send: G({ mode: "draft", maxPerHour: 6 }) } });
  check("(4) profile edit to draft + lower caps NARROWS the live pins at once (s1 -> draft, cap 6; s2 -> draft, cap 4 stays the min)", w.db.getSession(s1).mailAccess.send.mode === "draft" && w.db.getSession(s1).mailAccess.send.maxPerHour === 6 && w.db.getSession(s2).mailAccess.send.maxPerHour === 4);
  w.db.updateProfile("pN", { mailAccess: { folders: [], send: G({ mode: "send", maxPerHour: 100, maxPerHourProfile: 500, anyRecipient: true, recipients: { addresses: [], domains: [] } }) } });
  check("(4) profile edit that WIDENS (send, anyRecipient, caps 100) never widens a pinned session", w.db.getSession(s1).mailAccess.send.mode === "draft" && !w.db.getSession(s1).mailAccess.send.anyRecipient && w.db.getSession(s1).mailAccess.send.maxPerHour === 6, w.db.getSession(s1).mailAccess);
  w.db.updateProfile("pN", { mailAccess: { folders: [], send: { ...G(), connectionId: c2.id } } });
  check("(4) profile edit to ANOTHER connection drops the pinned grant (and a send-only row with nothing left reads as no mail access)", w.db.getSession(s1).mailAccess === undefined || w.db.getSession(s1).mailAccess === null, w.db.getSession(s1).mailAccess);
  w.db.insertProfile({ id: "pM", name: "pM", role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, mailAccess: { folders: [{ account: "imap:a@b.test", path: "INBOX" }], send: G() } });
  const s3 = w.addSession("n3", "pM", { folders: [{ account: "imap:a@b.test", path: "INBOX" }], send: G() });
  w.db.updateProfile("pM", { mailAccess: { folders: [{ account: "imap:a@b.test", path: "INBOX" }] } });
  const after = w.db.getSession(s3).mailAccess;
  check("(4) removing ONLY the send grant revokes send live and keeps the read folders", after.folders.length === 1 && after.send === undefined, after);
  w.db.updateProfile("pM", { mailAccess: null });
  check("(4) clearing mailAccess revokes everything live", !w.db.getSession(s3).mailAccess);
  // a tampered/invalid stored value fails closed
  w.db.db.prepare("UPDATE sessions SET mail_access = ? WHERE id = ?").run(JSON.stringify({ folders: [], send: { connectionId: "x", mode: "send" } }), s2);
  check("(4) an invalid stored send grant reads as NO grant (fail closed, never a half grant)", !w.db.getSession(s2).mailAccess);
  w.db.close();
}

// (5) REST binding check + human-only profile writers
{
  const w = makeWorld();
  const mailConn = w.addConnection(null, null);
  const plain = w.db.createConnection({ name: "api", host: "api.example.test", authScheme: "api-key", secretBlob: "x" });
  const stub = {};
  const app = await buildServer({ db: w.db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, mailMcp: stub, mailService: stub, control: stub, usageStatus: stub });
  const post = (mailAccess) => app.inject({ method: "POST", url: "/api/profiles", payload: { name: `p${Math.random()}`, role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, mailAccess } });
  const good = await post({ folders: [], send: base({ connectionId: mailConn.id }) });
  check("(5) POST /api/profiles with a send grant on an existing mail connection -> 201", good.statusCode === 201 && good.json().mailAccess.send.connectionId === mailConn.id, good.body.slice(0, 200));
  const missing = await post({ folders: [], send: base({ connectionId: "nope" }) });
  check("(5) a send grant naming a missing connection -> 400", missing.statusCode === 400 && /existing connection/.test(missing.body), missing.body.slice(0, 200));
  const wrong = await post({ folders: [], send: base({ connectionId: plain.id }) });
  check("(5) a send grant naming a NON-mail connection -> 400 (a generic connection is not send authorization)", wrong.statusCode === 400 && /mail connection/.test(wrong.body), wrong.body.slice(0, 200));
  const id = good.json().id;
  const put = await app.inject({ method: "PUT", url: `/api/profiles/${id}`, payload: { mailAccess: { folders: [], send: base({ connectionId: "gone" }) } } });
  check("(5) PUT applies the same binding check", put.statusCode === 400, put.body.slice(0, 200));
  const ev = await app.inject({ method: "GET", url: "/api/mail/send-events" });
  check("(5) GET /api/mail/send-events answers on the human REST surface", ev.statusCode === 200 && Array.isArray(ev.json().events));
  await app.close();
  w.db.close();
}

// (6) the ledger table is additive: a DB without it boots and gains it; stale `attempting` rows reconcile
{
  const file = path.join(home, "ledger.db");
  let db = new Db(file);
  db.insertProject({ id: "pl", name: "L", repoPath: "/r", vaultPath: "/r", config: {}, createdAt: new Date().toISOString(), archivedAt: null });
  db.db.exec("DROP TABLE mail_send_events");
  db.close();
  db = new Db(file);
  const cols = db.db.prepare("PRAGMA table_info(mail_send_events)").all().map((c) => c.name);
  check("(6) opening a DB that lacks mail_send_events creates it (additive CREATE IF NOT EXISTS)", cols.includes("outcome") && cols.includes("dup_key"), cols);
  db.reserveMailSend({ id: "e1", now: 1, sessionId: "s", profileId: null, connectionId: "c", mode: "send", recipients: ["a@b.test"], subject: "x", dupKey: "k", limits: { perSession: 9, perProfile: 9, perConnection: 9, windowMs: 3_600_000, dupWindowMs: 60_000 } });
  db.close();
  db = new Db(file);
  check("(6) a row left `attempting` survives a restart as `attempting` until the boot reconcile runs", db.listMailSendEvents()[0].outcome === "attempting");
  check("(6) boot reconcile -> delivery-unknown (counted, never re-sent)", db.reconcileStaleMailSends(2) === 1 && db.listMailSendEvents()[0].outcome === "delivery-unknown");
  db.close();
}

await finishAndExit(failures);
