import "./_guard.mjs";
// Card 20eee6b2 (phase 2b) — the OUTCOMES of an agent mail send/draft against the LOCAL smtp/imap fixtures:
// sent (From fixed, Sent copy filed), smtp-partial ("delivered N of M", counted), smtp-timeout / smtp-error
// (delivery unknown, counted as possibly sent, Sent copy still filed), definite failures (auth/rejected: NOT
// counted, no copy), a failed Sent APPEND (never changes the send outcome), drafts (never submitted), and the
// reply target (readable under the pinned folder grant only). Nothing here sends real mail.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailsend-out-");
requireHermeticEnv();

const { makeWorld, GRANT, mailInput, FROM } = await import("./_mail-send-fixture.mjs");
const { startSmtpFixture, startImapFixture } = await import("./_mail-net-fixtures.mjs");
const { MailRefusal } = await import("../dist/mail/access.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

let sid = 0;
const mk = async ({ smtpOpts = {}, imapOpts = {}, connOver = {}, worldOpts } = {}) => {
  const smtp = await startSmtpFixture({ security: "tls", ...smtpOpts });
  const imap = await startImapFixture(imapOpts);
  const w = makeWorld(worldOpts);
  const conn = w.addConnection(smtp, imap, connOver);
  const session = (grant) => w.addSession(`o${++sid}`, "pO", { ...GRANT({ connectionId: conn.id }), ...grant });
  const ev = () => w.db.listMailSendEvents({ limit: 100 });
  const done = async () => { await smtp.close(); await imap.close(); w.db.close(); };
  return { smtp, imap, w, conn, session, ev, done };
};

// (1) sent: From fixed, Sent copy filed, audit row complete
{
  const t = await mk();
  const s = t.session({});
  const acc = t.w.db.getSession(s).mailAccess;
  const svc = t.w.service();
  // A caller-supplied `from`/`bcc`/`headers` is not an input: the service ignores unknown keys, the router's strict schema rejects them.
  const r = await svc.send(s, acc, { ...mailInput({ text: "hello body" }), from: "evil@evil.test", bcc: ["x@evil.test"], headers: { "X-Evil": "1" } });
  const msg = t.smtp.messages[0];
  check("(1) a send is delivered once, outcome sent, ok", r.ok === true && r.outcome === "sent" && t.smtp.messages.length === 1, r);
  check("(1) the envelope sender is the connection's fixed address, whatever the input said", msg?.from === FROM);
  const text = msg?.raw.toString("utf8") ?? "";
  check("(1) the From header is the fixed identity; no Bcc, no injected header, no evil sender", /^From: .*owner@example\.test/mi.test(text) && !/bcc/i.test(text) && !/X-Evil/i.test(text) && !text.includes("evil.test"));
  check("(1) the recipients on the wire are exactly the allowed To", msg?.to.join() === "alice@example.test");
  check("(1) a copy was APPENDed to the Sent folder, byte-identical to what was submitted", t.imap.appended.length === 1 && t.imap.appended[0].folder === "Sent" && t.imap.appended[0].bytes.equals(msg.raw));
  const row = t.ev()[0];
  check("(1) the audit row says sent, with the message id and the copy outcome, and no body", row.outcome === "sent" && !!row.messageId && row.copy === "saved" && !JSON.stringify(row).includes("hello body"), row);
  check("(1) the result carries fixed text only (no server reply, no folder name)", !/Sent\b/.test(JSON.stringify(r)) && r.message === "sent");
  await t.done();
}

// (2) saveSentCopy:false -> no IMAP connection at all
{
  const t = await mk({ connOver: { saveSentCopy: false } });
  const s = t.session({});
  const r = await t.w.service().send(s, t.w.db.getSession(s).mailAccess, mailInput());
  check("(2) saveSentCopy:false -> delivered and NO IMAP command was issued", r.ok && t.imap.commands.length === 0 && t.ev()[0].copy === null, { r, cmds: t.imap.commands });
  await t.done();
}

// (3) a failed Sent APPEND never changes the send outcome
{
  const t = await mk({ imapOpts: { refuseAppend: true } });
  const s = t.session({});
  const r = await t.w.service().send(s, t.w.db.getSession(s).mailAccess, mailInput());
  check("(3) APPEND refused: the mail WAS sent, outcome stays `sent`, the failure is reported beside it", r.ok === true && r.outcome === "sent" && r.copy === "failed:imap-append-refused" && /Sent folder could not be saved/.test(r.message), r);
  check("(3) the audit row records the copy failure and still counts the send", t.ev()[0].outcome === "sent" && t.ev()[0].copy === "failed:imap-append-refused");
  await t.done();
}

// (4) smtp-partial: some recipients refused by the server -> "delivered N of M", counted, copy filed
{
  const t = await mk({ smtpOpts: { rejectRcpt: (a) => a === "bob@corp.test" } });
  const s = t.session({ maxPerHour: 1 });
  const acc = () => t.w.db.getSession(s).mailAccess;
  const svc = t.w.service();
  const r = await svc.send(s, acc(), mailInput({ to: ["alice@example.test", "bob@corp.test"] }));
  check("(4) outcome smtp-partial, NOT ok, accepted 1 of 2 and the text says so", r.ok === false && r.outcome === "smtp-partial" && r.accepted === 1 && /delivered to 1 of 2 recipients/.test(r.message), r);
  check("(4) the mail really reached the accepted recipient", t.smtp.messages.length === 1 && t.smtp.messages[0].to.join() === "alice@example.test");
  const row = t.ev()[0];
  check("(4) audit: smtp-partial with accepted=1", row.outcome === "smtp-partial" && row.accepted === 1, row);
  check("(4) a Sent copy is still filed (mail WAS delivered)", t.imap.appended.length === 1 && row.copy === "saved");
  const again = await svc.send(s, acc(), mailInput({ text: "second" }));
  check("(4) a partial delivery COUNTS toward the cap (cap 1 -> the next send is refused-rate)", again.outcome === "refused-rate", again);
  await t.done();
}

// (5) unknown delivery (timeout / unclassified error) is possibly-sent: counted, deduplicated, copy filed
for (const code of ["smtp-timeout", "smtp-error"]) {
  const t = await mk();
  const s = t.session({ maxPerHour: 1 });
  const acc = () => t.w.db.getSession(s).mailAccess;
  const svc = t.w.service({ submit: async () => ({ ok: false, code, raw: Buffer.from("Subject: x\r\n\r\nbody\r\n") }) });
  const r = await svc.send(s, acc(), mailInput({ text: code }));
  check(`(5) ${code}: not ok, outcome ${code}, text says delivery is unknown / possibly sent`, r.ok === false && r.outcome === code && /unknown/.test(r.message) && /possibly sent/.test(r.message), r);
  const again = await svc.send(s, acc(), mailInput({ text: `${code} again` }));
  check(`(5) ${code} COUNTS as possibly delivered: the next send is refused-rate`, again.outcome === "refused-rate", again);
  const retry = await svc.send(s, acc(), mailInput({ text: code }));
  check(`(5) ${code}: re-sending the SAME mail is refused (duplicate or rate), never silently re-sent`, retry.ok === false && t.smtp.messages.length === 0, retry);
  if (code === "smtp-timeout") check("(5) smtp-timeout: a Sent copy is filed (the mail may have been delivered)", t.imap.appended.length === 1 && t.ev().find((e) => e.outcome === "smtp-timeout")?.copy === "saved");
  await t.done();
}

// (6) a definite failure is NOT counted and files no copy
{
  const t = await mk({ smtpOpts: { rejectRcpt: () => true } });
  const s = t.session({ maxPerHour: 1 });
  const acc = () => t.w.db.getSession(s).mailAccess;
  const svc = t.w.service();
  const r = await svc.send(s, acc(), mailInput());
  check("(6) every recipient rejected -> smtp-rejected, nothing delivered, no copy", r.outcome === "smtp-rejected" && t.smtp.messages.length === 0 && t.imap.appended.length === 0, r);
  const badPw = t.w.service({ getPassword: () => "wrong-password" });
  const a = await badPw.send(s, acc(), mailInput({ text: "auth" }));
  check("(6) wrong credentials -> smtp-auth, no copy", a.outcome === "smtp-auth" && t.imap.appended.length === 0, a);
  const st = t.w.db.db.prepare("SELECT outcome FROM mail_send_events WHERE mode='send'").all().map((x) => x.outcome);
  const ok = await svc.send(s, acc(), mailInput({ text: "still allowed" }));
  check("(6) smtp-rejected / smtp-auth do NOT consume the cap (cap 1, two failures, the next real send still goes)", st.includes("smtp-rejected") && st.includes("smtp-auth") && ok.outcome === "smtp-rejected", { st, ok: ok.outcome });
  await t.done();
}

// (7) an unexpected throw after the reservation is possibly-sent: smtp-error, row resolved (not left attempting)
{
  const t = await mk();
  const s = t.session({});
  const svc = t.w.service({ submit: async () => { throw new Error("boom with a secret path C:\\private"); } });
  const r = await svc.send(s, t.w.db.getSession(s).mailAccess, mailInput());
  check("(7) a throwing transport -> smtp-error, fixed text, the error text is not echoed", r.outcome === "smtp-error" && !JSON.stringify(r).includes("private"), r);
  check("(7) the ledger row is resolved to smtp-error, not left `attempting`", t.ev()[0].outcome === "smtp-error");
  await t.done();
}

// (8) drafts: never submitted, filed in Drafts; a failed APPEND is a failed draft
{
  const t = await mk();
  const s = t.session({ mode: "draft" });
  const acc = () => t.w.db.getSession(s).mailAccess;
  const svc = t.w.service();
  const r = await svc.saveDraft(s, acc(), mailInput({ to: ["anyone@elsewhere.test"], text: "draft body" }));
  check("(8) a draft is saved to Drafts (role drafts, folder Drafts) and NOTHING is submitted over SMTP", r.ok === true && r.outcome === "drafted" && t.smtp.messages.length === 0 && t.imap.appended.length === 1 && t.imap.appended[0].folder === "Drafts", { r, cmds: t.imap.commands });
  check("(8) the saved draft carries the fixed From and the recipients as plain headers", /owner@example\.test/.test(t.imap.appended[0].bytes.toString("utf8")) && /anyone@elsewhere\.test/.test(t.imap.appended[0].bytes.toString("utf8")));
  check("(8) the audit row says drafted / saved", t.ev()[0].outcome === "drafted" && t.ev()[0].mode === "draft" && t.ev()[0].copy === "saved");
  await t.done();
  const f = await mk({ imapOpts: { refuseAppend: true } });
  const s2 = f.session({ mode: "draft" });
  const r2 = await f.w.service().saveDraft(s2, f.w.db.getSession(s2).mailAccess, mailInput());
  check("(8) a refused Drafts APPEND is draft-failed (nothing was saved) and says why", r2.ok === false && r2.outcome === "draft-failed" && /imap-append-refused/.test(r2.message) && f.smtp.messages.length === 0, r2);
  await f.done();
  // a send-mode grant may also draft
  const g = await mk();
  const s3 = g.session({ mode: "send" });
  const r3 = await g.w.service().saveDraft(s3, g.w.db.getSession(s3).mailAccess, mailInput());
  check("(8) a send-mode grant can also save a draft", r3.ok === true && g.smtp.messages.length === 0);
  await g.done();
}

// (9) the reply target is readable under the pinned folder grant only
{
  const ACCT = "imap:alice@imap.example.test";
  const reads = [];
  const fakeMail = { read: async (access, account, folder, id) => {
    reads.push({ access, account, folder, id });
    if (id === "gone") throw new MailRefusal("no such message");
    if (id === "weird") return { messageId: "<bad id with spaces@x>" };
    return { messageId: "<orig-1@example.test>" };
  } };
  const t = await mk({ worldOpts: { mail: fakeMail } });
  const sRead = t.w.addSession("reader", "pR", { folders: [{ account: ACCT, path: "INBOX" }], send: GRANT({ connectionId: t.conn.id }) });
  const svc = t.w.service();
  const acc = () => t.w.db.getSession(sRead).mailAccess;
  const ok = await svc.send(sRead, acc(), mailInput({ inReplyTo: { account: ACCT, folder: "INBOX", id: "m1" }, text: "reply" }));
  const wire = t.smtp.messages[0]?.raw.toString("utf8") ?? "";
  check("(9) a readable message threads the mail: In-Reply-To and References carry its Message-ID", ok.ok === true && /In-Reply-To: <orig-1@example\.test>/i.test(wire) && /References: <orig-1@example\.test>/i.test(wire), ok);
  check("(9) the lookup went through MailService.read with the session's PINNED grant (same folder allowlist as mail_read)", reads.length === 1 && reads[0].access.folders[0].path === "INBOX" && reads[0].id === "m1");
  const before = t.smtp.messages.length;
  const gone = await svc.send(sRead, acc(), mailInput({ inReplyTo: { account: ACCT, folder: "INBOX", id: "gone" }, text: "reply2" }));
  const weird = await svc.send(sRead, acc(), mailInput({ inReplyTo: { account: ACCT, folder: "INBOX", id: "weird" }, text: "reply3" }));
  const junk = await svc.send(sRead, acc(), mailInput({ inReplyTo: "<x@y>", text: "reply4" }));
  check("(9) an unreadable message, an unusable Message-ID and a malformed target are all refused-reply and nothing is submitted", gone.outcome === "refused-reply" && weird.outcome === "refused-reply" && junk.outcome === "refused-reply" && t.smtp.messages.length === before, [gone.outcome, weird.outcome, junk.outcome]);
  await t.done();
}

await finishAndExit(failures);
