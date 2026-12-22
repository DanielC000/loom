import "./_guard.mjs";
// Card 20eee6b2 (phase 2b) — the agent mail-send POLICY ORDER, one refusal per step, each proven to submit NOTHING
// (the local SMTP fixture sees zero messages) and to leave an audit row: grant -> mode -> connection -> shape ->
// recipient allowlist (normalised) -> recipient cap -> size caps -> reply target -> atomic {duplicate, rate caps}.
// Also: refusals/drafts never consume the cap, a crash-orphaned `attempting` row counts and is never re-sent, two
// concurrent calls can never both pass a cap or the duplicate window, and the audit row never holds a body.
// LOCAL fixtures only (127.0.0.1); nothing here sends real mail.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailsend-pol-");
requireHermeticEnv();

const { makeWorld, GRANT, mailInput } = await import("./_mail-send-fixture.mjs");
const { startSmtpFixture, startImapFixture } = await import("./_mail-net-fixtures.mjs");
const { MAIL_CONNECTION_MAX_PER_HOUR } = await import("@loom/shared");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const smtp = await startSmtpFixture({ security: "tls" });
const imap = await startImapFixture();
const w = makeWorld();
const conn = w.addConnection(smtp, imap);
const svc = w.service();
let sid = 0;
const session = (grant, profile = "pA") => w.addSession(`s${++sid}`, profile, grant === null ? null : { ...GRANT({ connectionId: conn.id }), ...grant });
const rows = () => w.db.listMailSendEvents({ limit: 500 });
const lastRow = () => rows()[0];
const sent = () => smtp.messages.length;
const noMail = async (label, fn) => { const before = sent(); const r = await fn(); check(label, r.ok === false && sent() === before, { r, delivered: sent() - before }); return r; };

// (1) grant / (2) mode
{
  const s = session(null);
  const r = await noMail("(1) no grant -> refused-no-grant, nothing submitted", () => svc.send(s, null, mailInput()));
  check("(1) ... fixed outcome + an audit row", r.outcome === "refused-no-grant" && lastRow().outcome === "refused-no-grant");
  const d = session({ mode: "draft" });
  const r2 = await noMail("(2) a draft-mode grant cannot send -> refused-mode", () => svc.send(d, w.db.getSession(d).mailAccess, mailInput()));
  check("(2) ... outcome refused-mode", r2.outcome === "refused-mode");
}

// (3) connection
{
  const bad = session({ connectionId: "does-not-exist" });
  const r = await noMail("(3) a grant naming a missing connection -> refused-connection", () => svc.send(bad, w.db.getSession(bad).mailAccess, mailInput()));
  check("(3) ... outcome refused-connection", r.outcome === "refused-connection");
  const plain = w.db.createConnection({ name: "api", host: "api.example.test", authScheme: "api-key", secretBlob: "x" });
  const notMail = session({ connectionId: plain.id });
  const r2 = await noMail("(3) a grant naming a NON-mail connection -> refused-connection", () => svc.send(notMail, w.db.getSession(notMail).mailAccess, mailInput()));
  check("(3) ... outcome refused-connection", r2.outcome === "refused-connection");
  const noPw = w.service({ getPassword: () => undefined });
  const ok = session({});
  const r3 = await noMail("(3) a connection whose password cannot be read -> refused-connection", () => noPw.send(ok, w.db.getSession(ok).mailAccess, mailInput({ text: "pw" })));
  check("(3) ... outcome refused-connection", r3.outcome === "refused-connection");
}

// (4) shape + normalisation
{
  const s = session({});
  const acc = () => w.db.getSession(s).mailAccess;
  const cases = [
    ["an empty To list", mailInput({ to: [] })],
    ["a non-array To", mailInput({ to: "alice@example.test" })],
    ["a quoted-pair address (covert-BCC shape)", mailInput({ to: ["a\\@b@c.test"] })],
    ["a group address", mailInput({ to: ["x:evil@example.test;"] })],
    ["a percent-hack address", mailInput({ to: ["a%evil.test@example.test"] })],
    ["a CRLF in the subject (header injection)", mailInput({ subject: "hi\r\nBcc: evil@example.test" })],
    ["a missing subject", mailInput({ subject: undefined })],
    ["an empty text", mailInput({ text: "  " })],
    ["a non-string text", mailInput({ text: { x: 1 } })],
  ];
  for (const [label, input] of cases) {
    const r = await noMail(`(4) ${label} -> refused-invalid`, () => svc.send(s, acc(), input));
    check(`(4) ${label}: outcome is refused-invalid`, r.outcome === "refused-invalid", r);
  }
}

// (5) recipient allowlist on NORMALISED addresses
{
  const s = session({});
  const acc = () => w.db.getSession(s).mailAccess;
  const r1 = await noMail("(5) a recipient off the list -> refused-recipient", () => svc.send(s, acc(), mailInput({ to: ["mallory@evil.test"] })));
  check("(5) ... outcome refused-recipient and a fixed text that does not echo the address", r1.outcome === "refused-recipient" && !JSON.stringify(r1).includes("mallory"));
  const r2 = await noMail("(5) ONE bad recipient refuses the WHOLE mail (the good one is not sent either)", () => svc.send(s, acc(), mailInput({ to: ["alice@example.test", "mallory@evil.test"] })));
  check("(5) ... outcome refused-recipient", r2.outcome === "refused-recipient");
  const r3 = await noMail("(5) a bad Cc refuses the whole mail", () => svc.send(s, acc(), mailInput({ cc: ["mallory@evil.test"] })));
  check("(5) ... outcome refused-recipient", r3.outcome === "refused-recipient");
  const r4 = await noMail("(5) the LOCAL PART is case-significant: Alice@example.test is not alice@example.test", () => svc.send(s, acc(), mailInput({ to: ["Alice@example.test"] })));
  check("(5) ... refused-recipient", r4.outcome === "refused-recipient");
  const before = sent();
  const ok = await svc.send(s, acc(), mailInput({ to: ["alice@EXAMPLE.TEST"], text: "domain case is folded" }));
  check("(5) the DOMAIN is case-folded: alice@EXAMPLE.TEST matches alice@example.test and is delivered", ok.ok === true && sent() === before + 1 && smtp.messages.at(-1).to.join() === "alice@example.test", ok);
  const dom = await svc.send(s, acc(), mailInput({ to: ["bob@CORP.test"], text: "domain entry" }));
  check("(5) a domain entry covers any local part at that domain (bob@CORP.test)", dom.ok === true, dom);
  const sub = await noMail("(5) a domain entry does NOT cover a subdomain (sub.corp.test)", () => svc.send(s, acc(), mailInput({ to: ["bob@sub.corp.test"], text: "sub" })));
  check("(5) ... refused-recipient", sub.outcome === "refused-recipient");
  const any = session({ anyRecipient: true, recipients: { addresses: [], domains: [] } });
  const okAny = await svc.send(any, w.db.getSession(any).mailAccess, mailInput({ to: ["stranger@elsewhere.test"], text: "anyone" }));
  check("(5) anyRecipient:true allows any (valid) recipient", okAny.ok === true, okAny);
}

// (6) recipient cap + dedupe across To/Cc  (7) size caps
{
  const s = session({ maxRecipientsPerMail: 2 });
  const acc = () => w.db.getSession(s).mailAccess;
  const r = await noMail("(6) 3 recipients with a cap of 2 -> refused-recipients-cap", () => svc.send(s, acc(), mailInput({ to: ["alice@example.test", "a@corp.test", "b@corp.test"] })));
  check("(6) ... outcome refused-recipients-cap", r.outcome === "refused-recipients-cap");
  const before = sent();
  const ok2 = await svc.send(s, acc(), mailInput({ to: ["alice@example.test"], cc: ["alice@example.test", "alice@EXAMPLE.test", "a@corp.test"], text: "dedupe2" }));
  check("(6) the cap counts DISTINCT normalised addresses: To+Cc listing alice@ three times (two domain spellings) plus a@corp.test is 2 recipients, within the cap of 2", ok2.ok === true && smtp.messages.at(-1).to.slice().sort().join() === "a@corp.test,alice@example.test" && sent() === before + 1, ok2);
  const s2 = session({});
  const big = await noMail("(7) a 201-char subject -> refused-size", () => svc.send(s2, w.db.getSession(s2).mailAccess, mailInput({ subject: "s".repeat(201) })));
  check("(7) ... outcome refused-size", big.outcome === "refused-size");
  const big2 = await noMail("(7) a text over the cap -> refused-size", () => svc.send(s2, w.db.getSession(s2).mailAccess, mailInput({ text: "t".repeat(100_001) })));
  check("(7) ... outcome refused-size", big2.outcome === "refused-size");
  const at = await svc.send(s2, w.db.getSession(s2).mailAccess, mailInput({ subject: "s".repeat(200), text: "t".repeat(100_000) }));
  check("(7) (negative control) a subject of exactly 200 and a text of exactly 100000 pass the size gate", at.ok === true, at.outcome);
}

// (8) reply target: send-only grant has no readable folders
{
  const s = session({});
  const r = await noMail("(8) inReplyTo with a send-only grant (no readable folder) -> refused-reply", () => svc.send(s, w.db.getSession(s).mailAccess, mailInput({ inReplyTo: { account: "imap:a@b.test", folder: "INBOX", id: "x" } })));
  check("(8) ... outcome refused-reply", r.outcome === "refused-reply");
}

// (9) rate limits (stubbed transport: no network, only the counting)
{
  const okSubmit = async (_ep, m) => ({ ok: true, messageId: "<m@example.test>", raw: Buffer.from("x"), recipients: [...m.to] });
  let submitted = 0;
  const counting = w.service({ submit: async (...a) => { submitted++; return okSubmit(...a); } });
  const s = session({ maxPerHour: 2 });
  const acc = () => w.db.getSession(s).mailAccess;
  const a1 = await counting.send(s, acc(), mailInput({ text: "r1" }));
  const a2 = await counting.send(s, acc(), mailInput({ text: "r2" }));
  const a3 = await counting.send(s, acc(), mailInput({ text: "r3" }));
  check("(9) per-SESSION cap 2: two sends pass, the third is refused-rate and was NOT submitted", a1.ok && a2.ok && a3.outcome === "refused-rate" && submitted === 2, { a1: a1.outcome, a2: a2.outcome, a3: a3.outcome, submitted });
  const before = submitted;
  for (let i = 0; i < 5; i++) await counting.send(s, acc(), mailInput({ to: ["mallory@evil.test"], text: `refused ${i}` }));
  check("(9) refusals never consume the cap (5 refusals later the cap state is unchanged)", (await counting.send(s, acc(), mailInput({ text: "r4" }))).outcome === "refused-rate" && submitted === before);
  const dr = session({ mode: "draft", maxPerHour: 1 });
  const appended = [];
  const drafting = w.service({ append: async (o) => { appended.push(o.role); return { ok: true, role: o.role }; } });
  for (let i = 0; i < 4; i++) await drafting.saveDraft(dr, w.db.getSession(dr).mailAccess, mailInput({ text: `d${i}` }));
  check("(9) drafts are never counted or limited (4 drafts under maxPerHour 1)", appended.length === 4, appended);

  // per-PROFILE cap across two sessions of one profile; per-CONNECTION cap across profiles
  const p1 = session({ maxPerHourProfile: 3 }, "pProf"), p2 = session({ maxPerHourProfile: 3 }, "pProf");
  const r = [];
  for (const [i, who] of [p1, p2, p1, p2].entries()) r.push((await counting.send(who, w.db.getSession(who).mailAccess, mailInput({ text: `prof${i}` }))).outcome);
  check("(9) per-PROFILE cap 3 across TWO sessions of one profile: the 4th send is refused-rate", JSON.stringify(r) === JSON.stringify(["sent", "sent", "sent", "refused-rate"]), r);

  const other = w.addConnection(smtp, imap);
  const results = [];
  for (let i = 0; i < MAIL_CONNECTION_MAX_PER_HOUR + 1; i++) {
    const who = session({ connectionId: other.id, maxPerHour: 100, maxPerHourProfile: 500 }, `pc${i}`);
    results.push((await counting.send(who, w.db.getSession(who).mailAccess, mailInput({ text: `conn${i}` }))).outcome);
  }
  check(`(9) per-CONNECTION cap (${MAIL_CONNECTION_MAX_PER_HOUR}/h) holds across ${MAIL_CONNECTION_MAX_PER_HOUR + 1} DIFFERENT profiles: the last is refused-rate`, results.slice(0, -1).every((x) => x === "sent") && results.at(-1) === "refused-rate", results.slice(-3));
}

// (10) rolling window: an old send stops counting after an hour (clock seam)
{
  let t = Date.now();
  const svcT = w.service({ now: () => t, submit: async (_e, m) => ({ ok: true, messageId: "<m@example.test>", raw: Buffer.from("x"), recipients: [...m.to] }) });
  const s = session({ maxPerHour: 1 });
  const acc = () => w.db.getSession(s).mailAccess;
  const a = await svcT.send(s, acc(), mailInput({ text: "w1" }));
  const b = await svcT.send(s, acc(), mailInput({ text: "w2" }));
  t += 3_600_001;
  const c = await svcT.send(s, acc(), mailInput({ text: "w3" }));
  check("(10) cap 1: the second is refused, and after the hour rolls past the third is allowed again", a.ok && b.outcome === "refused-rate" && c.ok, [a.outcome, b.outcome, c.outcome]);
  // (11) duplicate window
  const sd = session({ maxPerHour: 5 });
  const accd = () => w.db.getSession(sd).mailAccess;
  const d1 = await svcT.send(sd, accd(), mailInput({ text: "dupe" }));
  t += 1000;
  const d2 = await svcT.send(sd, accd(), mailInput({ text: "dupe" }));
  t += 60_000;
  const d3 = await svcT.send(sd, accd(), mailInput({ text: "dupe" }));
  check("(11) after the 60s window passes the same mail is allowed again", d1.ok && d3.ok, [d1.outcome, d3.outcome]);
  check("(11) an identical mail inside 60s is refused-duplicate with the age, never silently", d2.outcome === "refused-duplicate" && /duplicate of a mail sent 1s ago, not sent again/.test(d2.message), d2);
}

// (12) two CONCURRENT calls in this one process cannot both pass a cap or the duplicate window. This exercises the
// in-process interleaving of two awaiting calls (one DB connection, a synchronous reserve); it does NOT prove the
// reservation is a database transaction against a second connection or process.
{
  // The transport is held open until BOTH calls were issued (event-anchored, no timer): a non-atomic check-then-insert
  // would let both pass their reservation while the first is still "in flight".
  let submitted = 0;
  let release;
  let gate = new Promise((r) => { release = r; });
  const slow = w.service({ submit: async (_e, m) => { submitted++; await gate; return { ok: true, messageId: "<m@example.test>", raw: Buffer.from("x"), recipients: [...m.to] }; } });
  const s = session({ maxPerHour: 1 });
  const acc = () => w.db.getSession(s).mailAccess;
  const pending1 = [slow.send(s, acc(), mailInput({ text: "race-a" })), slow.send(s, acc(), mailInput({ text: "race-b" }))];
  release();
  const [x, y] = await Promise.all(pending1);
  check("(12) cap 1 + two CONCURRENT different mails: exactly one is submitted, the other is refused-rate", submitted === 1 && [x.outcome, y.outcome].sort().join() === "refused-rate,sent", { submitted, x: x.outcome, y: y.outcome });
  const s2 = session({});
  submitted = 0;
  gate = new Promise((r) => { release = r; });
  const pending2 = [slow.send(s2, w.db.getSession(s2).mailAccess, mailInput({ text: "race-same" })), slow.send(s2, w.db.getSession(s2).mailAccess, mailInput({ text: "race-same" }))];
  release();
  const [p, q] = await Promise.all(pending2);
  check("(12) two CONCURRENT identical mails: exactly one is submitted, the other is refused-duplicate", submitted === 1 && [p.outcome, q.outcome].sort().join() === "refused-duplicate,sent", { submitted, p: p.outcome, q: q.outcome });
}

// (13) a crash-orphaned `attempting` row counts, boot marks it delivery-unknown, and it is never re-sent
{
  const s = session({ maxPerHour: 1 });
  w.db.reserveMailSend({ id: "orphan-1", now: Date.now(), sessionId: s, profileId: "pA", connectionId: conn.id, mode: "send", recipients: ["alice@example.test"], subject: "orphan", dupKey: "k", limits: { perSession: 5, perProfile: 50, perConnection: 500, windowMs: 3_600_000, dupWindowMs: 60_000 } });
  const before = sent();
  const r1 = await svc.send(s, w.db.getSession(s).mailAccess, mailInput({ text: "after crash" }));
  check("(13) an `attempting` row (crash mid-send) COUNTS toward the cap: the next send is refused-rate", r1.outcome === "refused-rate" && sent() === before, r1);
  const n = w.db.reconcileStaleMailSends(Date.now());
  const row = w.db.listMailSendEvents({ limit: 500 }).find((e) => e.id === "orphan-1");
  check("(13) boot reconcile marks it delivery-unknown, and nothing was re-sent", n >= 1 && row.outcome === "delivery-unknown" && sent() === before, { n, row });
  const r2 = await svc.send(s, w.db.getSession(s).mailAccess, mailInput({ text: "after reconcile" }));
  check("(13) delivery-unknown STILL counts toward the cap", r2.outcome === "refused-rate", r2);
}

// (14) the audit never holds a body
{
  const marker = "BODY-MARKER-9d41c7";
  const s = session({});
  await svc.send(s, w.db.getSession(s).mailAccess, mailInput({ text: `secret ${marker}`, subject: "audit subject" }));
  await svc.send(s, w.db.getSession(s).mailAccess, mailInput({ to: ["mallory@evil.test"], text: `secret ${marker} 2` }));
  const all = JSON.stringify(rows());
  check("(14) no audit row contains the body text", !all.includes(marker));
  check("(14) the audit rows DO carry time, session, recipients and subject", rows().some((r) => r.subject === "audit subject" && r.sessionId === s && r.recipients.includes("alice@example.test") && r.ts > 0));
  const raw = w.db.db.prepare("SELECT * FROM mail_send_events").all();
  check("(14) (negative control) the marker really was sent (it is in the delivered message), so its absence from the ledger is meaningful", smtp.messages.some((m) => m.raw.toString("utf8").includes(marker)));
  check("(14) the ledger table has no column that could hold a body", !Object.keys(raw[0]).some((k) => /body|text|content|raw/i.test(k)), Object.keys(raw[0]));
}

// (15) a connection lost AFTER the message was handed over is delivery-UNKNOWN: it is COUNTED, so the hourly cap and
// the 60 s duplicate window both refuse the follow-up, and the agent is told not to resend. Real SMTP client against a
// server that reads DATA and then destroys the socket (the server really holds the mail).
{
  const drop = await startSmtpFixture({ security: "tls", dropAfterData: true });
  const dconn = w.addConnection(drop, imap);
  const s = w.addSession(`s${++sid}`, "pA", { ...GRANT({ connectionId: dconn.id }), maxPerHour: 1 });
  const acc = () => w.db.getSession(s).mailAccess;
  const r1 = await svc.send(s, acc(), mailInput({ text: "dropped after data" }));
  check("(15) the server received the mail but the client saw a lost connection: outcome smtp-error, not smtp-connect", drop.messages.length === 1 && r1.ok === false && r1.outcome === "smtp-error", r1);
  check("(15) ... the agent text says delivery is unknown and not to resend", /delivery is unknown/.test(r1.message) && /do not resend/.test(r1.message), r1.message);
  check("(15) ... no Sent copy was filed for an unknown outcome (copy is none, nothing appended)", r1.copy === undefined && w.db.db.prepare("SELECT copy FROM mail_send_events WHERE session_id = ?").get(s).copy === null);
  check("(15) ... and the ledger row is a counted outcome", rows().find((x) => x.sessionId === s)?.outcome === "smtp-error");
  const r2 = await svc.send(s, acc(), mailInput({ text: "dropped after data" }));
  check("(15) an identical retry inside the window is refused-duplicate (nothing submitted)", r2.outcome === "refused-duplicate" && drop.messages.length === 1, r2);
  const r3 = await svc.send(s, acc(), mailInput({ text: "a different mail" }));
  check("(15) a DIFFERENT mail is refused-rate by maxPerHour:1 (nothing submitted)", r3.outcome === "refused-rate" && drop.messages.length === 1, r3);
  await drop.close();
  // negative control: a never-connected failure is definite non-delivery and stays UNCOUNTED (the next send is allowed).
  const dead = await startSmtpFixture({ security: "tls" });
  const deadPort = dead.port;
  await dead.close();
  const cconn = w.addConnection({ port: deadPort }, imap);
  const s2 = w.addSession(`s${++sid}`, "pA", { ...GRANT({ connectionId: cconn.id }), maxPerHour: 1 });
  const c1 = await svc.send(s2, w.db.getSession(s2).mailAccess, mailInput({ text: "closed port" }));
  const c2 = await svc.send(s2, w.db.getSession(s2).mailAccess, mailInput({ text: "closed port again" }));
  check("(15) (control) a refused connection is smtp-connect, uncounted: a second attempt is also submitted, not rate-limited", c1.outcome === "smtp-connect" && c2.outcome === "smtp-connect", [c1.outcome, c2.outcome]);
}

// (16) drafts and refusals have a generous ledger-bounding ceiling (never a send cap)
{
  const { MAIL_DRAFTS_MAX_PER_HOUR, MAIL_REFUSALS_LOGGED_MAX_PER_HOUR } = await import("../dist/mail/sendOutcomes.js");
  const s = session({ mode: "draft" });
  const acc = () => w.db.getSession(s).mailAccess;
  for (let i = 0; i < MAIL_DRAFTS_MAX_PER_HOUR; i++) w.db.reserveMailSend({ id: `d${i}`, now: Date.now(), sessionId: s, profileId: "pA", connectionId: conn.id, mode: "draft", recipients: [], subject: "d", dupKey: `k${i}`, limits: { perSession: 5, perProfile: 50, perConnection: 500, windowMs: 3_600_000, dupWindowMs: 60_000 } });
  const r = await svc.saveDraft(s, acc(), mailInput({ text: "one draft too many" }));
  check("(16) past the hourly draft ceiling a draft is refused-rate", r.outcome === "refused-rate", r);
  const s2 = session({});
  const total = () => w.db.db.prepare("SELECT COUNT(*) AS n FROM mail_send_events WHERE session_id = ?").get(s2).n;
  for (let i = 0; i < MAIL_REFUSALS_LOGGED_MAX_PER_HOUR + 20; i++) await svc.send(s2, w.db.getSession(s2).mailAccess, mailInput({ to: ["mallory@evil.test"] }));
  const last = await svc.send(s2, w.db.getSession(s2).mailAccess, mailInput({ to: ["mallory@evil.test"] }));
  check("(16) refusals stop being written at the ceiling (plus exactly ONE suppressed marker), yet the agent is still told refused-recipient", total() === MAIL_REFUSALS_LOGGED_MAX_PER_HOUR + 1 && last.outcome === "refused-recipient", [total(), last.outcome]);
  check("(16) ... the marker row is refused-suppressed and there is only one", w.db.db.prepare("SELECT COUNT(*) AS n FROM mail_send_events WHERE session_id = ? AND outcome = 'refused-suppressed'").get(s2).n === 1);
}

await smtp.close();
await imap.close();
w.db.close();
await finishAndExit(failures);
