import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 20eee6b2 (phase 2a) — the SMTP submission wrapper (mail/smtp.ts) against a LOCAL smtp-server fixture
// on 127.0.0.1 (never a real host). Proves: implicit TLS and STARTTLS both deliver; the envelope sender and the
// From header are the connection's fixed address (a caller cannot change either); TLS is MANDATORY (a server
// that hides STARTTLS, or an untrusted certificate, is refused BEFORE any credential is sent); bad credentials,
// a rejected recipient and an unreachable port are CLASSIFIED without echoing any server text; header-injection
// shaped input never reaches the wire.
// Run: 1) build, 2) node test/mail-smtp.mjs
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = mkdtempManaged("loom-mail-smtp-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { submitMail, buildMessage } = await import("../dist/mail/smtp.js");
const { startSmtpFixture, startStallingSmtp, closedWithin, USER, PASSWORD } = await import("./_mail-net-fixtures.mjs");
const { TEST_CERT, OTHER_CERT, OTHER_KEY } = await import("./_mail-test-tls.mjs");

const FROM = { address: "owner@example.test", name: "The Owner" };
const base = (ep) => ({ host: "127.0.0.1", user: USER, password: PASSWORD, trustedCa: TEST_CERT, ...ep });
const msg = (over = {}) => ({ from: FROM, to: ["alice@example.test"], subject: "hello", text: "line one\nline two", ...over });

// (1) implicit TLS delivers, From/envelope are the fixed identity, recipients in the envelope.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const r = await submitMail(base({ port: srv.port, security: "tls" }), msg({ cc: ["bob@example.test"] }));
  check("(1) implicit TLS submission succeeds", r.ok === true);
  const got = srv.messages[0];
  check("(1) exactly one message reached the server", srv.messages.length === 1);
  check("(1) envelope sender is the fixed address", got?.from === "owner@example.test");
  check("(1) envelope recipients are to+cc, nothing else", JSON.stringify(got?.to.sort()) === JSON.stringify(["alice@example.test", "bob@example.test"]));
  const text = got?.raw.toString("utf8") ?? "";
  check("(1) From header carries the fixed address and display name", /^From: .*owner@example\.test/m.test(text) && /The Owner/.test(text));
  check("(1) the Message-ID is minted by Loom on the sender's domain", r.ok && /^<[0-9a-f-]{36}@example\.test>$/.test(r.messageId) && text.includes(r.messageId));
  check("(1) the message is text/plain only (no html part, no attachment)", /Content-Type: text\/plain/i.test(text) && !/text\/html|multipart/i.test(text));
  check("(1) the returned raw bytes are exactly what the server received (the Sent-copy source)", r.ok && r.raw.equals(got.raw));
  await srv.close();
}

// (2) STARTTLS delivers too.
{
  const srv = await startSmtpFixture({ security: "starttls" });
  const r = await submitMail(base({ port: srv.port, security: "starttls" }), msg());
  check("(2) STARTTLS submission succeeds", r.ok === true && srv.messages.length === 1);
  await srv.close();
}

// (3) TLS is MANDATORY: a server with NO STARTTLS at all (and one that would happily take a plaintext AUTH)
// is refused, and NO credential was ever sent. The fixture's own safety is switched off so the assertion
// measures the CLIENT.
{
  const srv = await startSmtpFixture({ security: "starttls", noStarttls: true });
  const r = await submitMail(base({ port: srv.port, security: "starttls" }), msg());
  check("(3) a server that offers no STARTTLS is refused", r.ok === false);
  check("(3) ... before any AUTH was attempted (no plaintext credential)", srv.authAttempts.length === 0 && srv.messages.length === 0);
  await srv.close();
}
// (3b) negative control: the SAME fixture, asked for a plaintext AUTH by a raw client, DOES record the attempt —
// so "authAttempts === 0" above is a real measurement, not a fixture that can never see one.
{
  const srv = await startSmtpFixture({ security: "starttls", noStarttls: true });
  await new Promise((resolve) => {
    const s = net.connect(srv.port, "127.0.0.1");
    const script = ["EHLO t\r\n", `AUTH PLAIN ${Buffer.from(`\0${USER}\0${PASSWORD}`).toString("base64")}\r\n`, "QUIT\r\n"];
    s.on("data", () => { const next = script.shift(); if (next) s.write(next); });
    s.on("close", resolve);
    s.on("error", resolve);
  });
  check("(3b) (negative control) the fixture records a plaintext AUTH when a client sends one", srv.authAttempts.length === 1);
  await srv.close();
}

// (4) An UNTRUSTED certificate is refused (verification is on) and classified as a TLS failure.
{
  const srv = await startSmtpFixture({ security: "tls", builtinCert: true });
  const r = await submitMail(base({ port: srv.port, security: "tls" }), msg());
  check("(4) an untrusted server certificate is refused", r.ok === false && r.code === "smtp-tls");
  check("(4) ... and no credential or message reached it", srv.authAttempts.length === 0 && srv.messages.length === 0);
  await srv.close();
}

// (5) wrong password -> classified auth failure; the failure carries no server text.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const r = await submitMail(base({ port: srv.port, security: "tls", password: "wrong-pass" }), msg());
  check("(5) bad credentials are classified smtp-auth", r.ok === false && r.code === "smtp-auth");
  check("(5) the failure object has only {ok, code, raw}", JSON.stringify(Object.keys(r).sort()) === JSON.stringify(["code", "ok", "raw"]));
  check("(5) nothing was delivered", srv.messages.length === 0);
  await srv.close();
}

// (6) SMTP is not atomic across recipients: when the server refuses SOME RCPTs it still accepts the message for
// the rest. That must surface as a FAILURE that says mail was delivered (smtp-partial + the accepted count) —
// never as a clean send, never as a plain rejection that hides the delivery. (The recipient POLICY layer is the
// all-or-nothing gate and runs before submission.)
{
  const srv = await startSmtpFixture({ security: "tls", rejectRcpt: (a) => a === "bad@example.test" });
  const r = await submitMail(base({ port: srv.port, security: "tls" }), msg({ to: ["alice@example.test", "bad@example.test"] }));
  check("(6) a partially rejected submission is reported as smtp-partial, not ok", r.ok === false && r.code === "smtp-partial" && r.accepted === 1);
  check("(6) ... and it truthfully delivered to the accepted recipient only", srv.messages.length === 1 && JSON.stringify(srv.messages[0].to) === JSON.stringify(["alice@example.test"]));
  const all = await startSmtpFixture({ security: "tls", rejectRcpt: () => true });
  const r2 = await submitMail(base({ port: all.port, security: "tls" }), msg());
  check("(6) every recipient refused is a plain smtp-rejected with nothing delivered", r2.ok === false && r2.code === "smtp-rejected" && all.messages.length === 0);
  await all.close();
  await srv.close();
}

// (7) an unreachable port is classified smtp-connect (a port we just closed).
{
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const r = await submitMail(base({ port, security: "tls" }), msg());
  check("(7) a closed port is classified smtp-connect", r.ok === false && r.code === "smtp-connect");
}

// (7b) a connection that dies AFTER the whole message was handed over (before the final 250) is NOT a connect
// failure: the server has the mail, so delivery is unknown (smtp-error), never smtp-connect.
for (const security of ["tls", "starttls"]) {
  const srv = await startSmtpFixture({ security, dropAfterData: true });
  const r = await submitMail(base({ port: srv.port, security }), msg());
  check(`(7b) ${security}: the server received the whole message (the fixture really delivered)`, srv.messages.length === 1);
  check(`(7b) ${security}: a connection lost after DATA is smtp-error (delivery unknown), not smtp-connect`, r.ok === false && r.code === "smtp-error", r);
  await srv.close();
}

// (7c) the classification must NOT depend on nodemailer's log wording: take the REAL error nodemailer raises for a
// post-DATA drop and classify it as if the "connection established" marker had never fired (connected=false).
// It is still smtp-error; only the positive pre-connection codes are smtp-connect.
{
  const { createTransport } = await import("nodemailer");
  const { classifySmtpFailure } = await import("../dist/mail/smtp.js");
  const srv = await startSmtpFixture({ security: "tls", dropAfterData: true });
  const t = createTransport({ host: "127.0.0.1", port: srv.port, secure: true, auth: { user: USER, pass: PASSWORD }, tls: { ca: TEST_CERT, servername: "127.0.0.1" } });
  let err;
  try { await t.sendMail({ envelope: { from: "owner@example.test", to: ["alice@example.test"] }, raw: Buffer.from("Subject: x\r\n\r\nbody\r\n") }); } catch (e) { err = e; }
  t.close();
  check("(7c) (setup) the real post-DATA drop error is a socket-level code, i.e. the shape the old code called smtp-connect", err && ["ECONNECTION", "ESOCKET"].includes(err.code) && srv.messages.length === 1, err && { code: err.code, orig: err.originalCode });
  check("(7c) with the log marker NEVER fired (connected=false) a post-DATA drop is still smtp-error", classifySmtpFailure(err, false) === "smtp-error");
  check("(7c) ... and with it fired", classifySmtpFailure(err, true) === "smtp-error");
  for (const [label, e] of [["EDNS", { code: "EDNS" }], ["ECONNREFUSED", { code: "ESOCKET", originalCode: "ECONNREFUSED" }], ["ENOTFOUND", { code: "ESOCKET", originalCode: "ENOTFOUND" }], ["EHOSTUNREACH", { code: "ESOCKET", originalCode: "EHOSTUNREACH" }], ["ENETUNREACH", { code: "ESOCKET", originalCode: "ENETUNREACH" }]]) {
    check(`(7c) (control) ${label} is a definite smtp-connect whatever the marker says`, classifySmtpFailure(e, false) === "smtp-connect" && classifySmtpFailure(e, true) === "smtp-connect");
  }
  check("(7c) (control) a bare ECONNRESET/ECONNECTION is NOT smtp-connect", classifySmtpFailure({ code: "ESOCKET", originalCode: "ECONNRESET" }, false) === "smtp-error" && classifySmtpFailure({ code: "ECONNECTION" }, false) === "smtp-error");
  await srv.close();
}

// (8) invalid / injection-shaped input never reaches the wire and is classified invalid-message.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const ep = base({ port: srv.port, security: "tls" });
  const bad = [
    ["CRLF in subject", msg({ subject: "hi\r\nBcc: evil@example.test" })],
    ["CRLF in a recipient", msg({ to: ["alice@example.test\r\nRCPT TO:<evil@example.test>"] })],
    ["a display-name list in a recipient", msg({ to: ["Alice <alice@example.test>, evil@example.test"] })],
    ["a comma-joined recipient list", msg({ to: ["alice@example.test,evil@example.test"] })],
    ["no recipients", msg({ to: [] })],
    ["a malformed In-Reply-To", msg({ inReplyTo: "<a@b>\r\nX-Evil: 1" })],
    ["CRLF in the From display name", msg({ from: { address: "owner@example.test", name: "x\r\nBcc: evil@example.test" } })],
  ];
  for (const [label, m] of bad) {
    const r = await submitMail(ep, m);
    check(`(8) ${label}: refused as invalid-message`, r.ok === false && r.code === "invalid-message");
  }
  check("(8) none of them reached the server", srv.messages.length === 0 && srv.connections === 0);
  await srv.close();
}

// (9) body text cannot smuggle a header or a second message; dot-stuffing round-trips.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const body = "ok\r\n.\r\nMAIL FROM:<evil@example.test>\r\nRCPT TO:<evil@example.test>\r\n\r\n.hidden dot line";
  const r = await submitMail(base({ port: srv.port, security: "tls" }), msg({ text: body }));
  check("(9) a hostile body is delivered as ONE message to the ONE recipient", r.ok && srv.messages.length === 1 && srv.messages[0].to.length === 1 && srv.messages[0].to[0] === "alice@example.test");
  check("(9) the body bytes are intact after the round trip", srv.messages[0]?.raw.toString("utf8").includes(".hidden dot line"));
  await srv.close();
}

// (10) buildMessage (the Drafts payload path): identical shape, no network.
{
  const b = await buildMessage(msg({ inReplyTo: "<orig-1@example.test>", references: ["<orig-0@example.test>", "<orig-1@example.test>"] }));
  const t = b.raw.toString("utf8");
  check("(10) threading headers are set from structured fields", /In-Reply-To: <orig-1@example\.test>/.test(t) && /References: <orig-0@example\.test> <orig-1@example\.test>/.test(t));
  check("(10) buildMessage never opens a socket (returns recipients + id only)", b.recipients.length === 1 && typeof b.messageId === "string");
}

// (11) an oversized message is refused before any connection.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const r = await submitMail(base({ port: srv.port, security: "tls" }), msg({ text: "x".repeat(1_100_000) }));
  check("(11) a >1MB message is refused as invalid-message with no connection", r.ok === false && r.code === "invalid-message" && srv.connections === 0);
  await srv.close();
}

// (12) F1: every address (From and each recipient) must pass the SAME strict validator the connection config
// uses, so the header and the envelope can never disagree. Each shape below was MEASURED to do harm against the
// first version: a quoted-pair local part became an envelope RCPT with no header (covert BCC), a comment made
// header != envelope, a group delivered to its member, a non-ASCII local part needed SMTPUTF8.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const ep = base({ port: srv.port, security: "tls" });
  for (const [label, addr] of [
    ["a quoted-pair local part (covert BCC)", "a\\@b@c.test"],
    ["a comment in the address", "a(b)@c.test"],
    ["a group syntax address", "x:evil@attacker.test"],
    ["a non-ASCII local part (SMTPUTF8)", "ü@ex.test"],
    ["a percent-hack local part", "victim%evil.test@relay.test"],
    ["a bang-path local part", "evil.test!victim@relay.test"],
  ]) {
    const r = await submitMail(ep, msg({ to: [addr] }));
    check(`(12) a recipient with ${label} is refused as invalid-message`, r.ok === false && r.code === "invalid-message");
    const r2 = await submitMail(ep, msg({ from: { address: addr } }));
    check(`(12) a From with ${label} is refused as invalid-message`, r2.ok === false && r2.code === "invalid-message");
  }
  check("(12) none of them reached the server", srv.messages.length === 0 && srv.connections === 0);
  // normalisation: the domain is lower-cased, the header lists EXACTLY the envelope recipients.
  const r = await submitMail(ep, msg({ from: { address: "Owner@EXAMPLE.test" }, to: ["Alice@Example.TEST"], cc: ["bob@example.test"] }));
  const got = srv.messages[0];
  check("(12) the domain is lower-cased (and the local part kept) in the envelope", r.ok && got?.from === "Owner@example.test" && got.to.includes("Alice@example.test"));
  const head = got?.raw.toString("utf8").split("\r\n\r\n")[0] ?? "";
  const hdrAddrs = [...head.matchAll(/^(?:To|Cc): (.*(?:\r\n[ \t].*)*)$/gm)].flatMap((m) => [...m[1].matchAll(/[\w.+-]+@[\w.-]+/g)].map((x) => x[0]));
  check("(12) the To/Cc headers list exactly the envelope recipients", JSON.stringify([...hdrAddrs].sort()) === JSON.stringify([...(got?.to ?? [])].sort()));
  await srv.close();
}

// (13) F4: the same recipient twice (also differing only by domain case, or in To and Cc) is ONE recipient, so
// it can never be misreported as smtp-partial.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const r = await submitMail(base({ port: srv.port, security: "tls" }), msg({ to: ["alice@example.test", "alice@EXAMPLE.test"], cc: ["alice@example.test", "bob@example.test"] }));
  check("(13) duplicate recipients (after normalising) are sent once and the send is a clean success", r.ok === true && r.recipients.length === 2);
  check("(13) the server saw each recipient exactly once", srv.messages.length === 1 && JSON.stringify([...srv.messages[0].to].sort()) === JSON.stringify(["alice@example.test", "bob@example.test"]));
  await srv.close();
}

// (14) F8: input length is capped BEFORE nodemailer encodes it.
{
  const srv = await startSmtpFixture({ security: "tls" });
  const ep = base({ port: srv.port, security: "tls" });
  const t0 = performance.now();
  const big = await submitMail(ep, msg({ text: "é".repeat(5_000_000) }));
  check("(14) a 5M-character body is refused as invalid-message without a connection", big.ok === false && big.code === "invalid-message" && srv.connections === 0);
  check("(14) ... and refused fast (no encoding work), not after building the message", performance.now() - t0 < 1500);
  const longSubject = await submitMail(ep, msg({ subject: "s".repeat(5000) }));
  check("(14) an over-long subject is refused", longSubject.ok === false && longSubject.code === "invalid-message");
  const many = await submitMail(ep, msg({ to: Array.from({ length: 200 }, (_, i) => `u${i}@example.test`) }));
  check("(14) an excessive recipient count is refused", many.ok === false && many.code === "invalid-message");
  await srv.close();
}

// (16) A certificate the client TRUSTS as an anchor but whose SAN does not cover the host it connected to
// (SAN DNS:other.test, connected to 127.0.0.1) is refused: trust in the issuer is not trust in the name. The
// matching-SAN case (1)/(2) is the control: the same mechanism with a covering SAN succeeds.
{
  for (const security of ["tls", "starttls"]) {
    const srv = await startSmtpFixture({ security, tls: { key: OTHER_KEY, cert: OTHER_CERT } });
    const r = await submitMail(base({ port: srv.port, security, trustedCa: OTHER_CERT }), msg());
    check(`(16) ${security}: a trusted-anchor cert with a SAN mismatch is smtp-tls`, r.ok === false && r.code === "smtp-tls");
    check(`(16) ${security}: no credential and no message reached the server`, srv.authAttempts.length === 0 && srv.messages.length === 0);
    await srv.close();
  }
}

// (15) F3b: at the overall deadline the IN-FLIGHT connection is aborted and closed (nodemailer's transport.close()
// alone does not close it), so a server that stalls or drip-feeds after DATA can neither hold the socket nor
// "deliver" after smtp-timeout was reported. `timeoutMs` is the endpoint's overall deadline (default 45s).
{
  const srv = await startStallingSmtp();
  const t0 = performance.now();
  const r = await submitMail(base({ port: srv.port, security: "tls", timeoutMs: 800 }), msg());
  const dt = performance.now() - t0;
  check(`(15) a server that never answers the final dot is smtp-timeout at the deadline (${Math.round(dt)}ms)`, r.ok === false && r.code === "smtp-timeout" && dt < 5000);
  check("(15) the server really did receive the whole DATA (so the stall was after delivery began)", srv.dataComplete === 1);
  check("(15) the client's connection was CLOSED (the server side saw the close)", srv.accepted.length === 1 && (await closedWithin(srv.accepted[0], 2000)));
  await srv.close();
  // (negative control) closedWithin is false for a socket that is still open, so the check above is measurable.
  const open = await startStallingSmtp();
  const { default: tlsMod } = await import("node:tls");
  const keep = tlsMod.connect({ host: "127.0.0.1", port: open.port, ca: TEST_CERT });
  await new Promise((res) => keep.once("secureConnect", res));
  const serverSide = await open.firstAccepted;
  check("(15) (negative control) closedWithin is false while the client still holds the connection", (await closedWithin(serverSide, 300)) === false);
  keep.destroy();
  await open.close();
}

// (16) m3 + NIT: threading ids are bounded BEFORE nodemailer encodes them, and an encoded-word shaped local part is refused.
{
  const longId = `<${"a".repeat(300)}@example.test>`;
  const refused = async (m) => { try { await buildMessage(m); return false; } catch { return true; } };
  check("(16) m3: an over-long In-Reply-To id is refused", await refused(msg({ inReplyTo: longId })));
  check("(16) m3: an over-long References id is refused", await refused(msg({ references: [longId] })));
  check("(16) m3: more than 20 References ids are refused", await refused(msg({ references: Array.from({ length: 21 }, (_, i) => `<r${i}@example.test>`) })));
  check("(16) m3: (negative control) 20 ordinary ids and a normal In-Reply-To are accepted", !(await refused(msg({ inReplyTo: "<o@example.test>", references: Array.from({ length: 20 }, (_, i) => `<r${i}@example.test>`) }))));
  check("(16) NIT: a local part containing `=?` is refused", await refused(msg({ to: ["=?utf-8?q?x?=@example.test"] })));
  check("(16) NIT: (negative control) a local part with `=` alone is accepted", !(await refused(msg({ to: ["a=b@example.test"] }))));
}

await finishAndExit(failures);
