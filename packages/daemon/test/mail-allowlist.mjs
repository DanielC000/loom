import "./_guard.mjs";
// loom-mail (card dd0f334b) — THE SECURITY TEST: the folder allowlist is enforced server-side on every tool,
// a non-selected folder is indistinguishable from a nonexistent one, traversal/junction/forged-id attempts are
// refused, the allowlist is re-read per call, no mail content reaches a log, and a big mbox does not stall the
// event loop. The REAL MailMcpRouter + MailService are driven over an in-memory MCP transport against a FIXTURE
// profile (never a real one).
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailallow-home-");
requireHermeticEnv();

const { buildMailFixture, mboxMessage, SENTINELS } = await import("./_mail-fixture.mjs");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { MailService, REFUSED } = await import("../dist/mail/access.js");
const { MailMcpRouter } = await import("../dist/mcp/mail.js");
const { logInboundMcpRequest } = await import("../dist/mcp/inbound-log.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`); if (!cond) failures++; };

const root = mkdtempManaged("mailallow-fx-");
const fx = buildMailFixture(root);
const { imap, local, maildir } = fx.ids;

// A 30 MB mbox folder, plus an escape attempt via a junction/symlink, inside the allowed account.
const bigPath = path.join(fx.dirs.imapDir, "Big");
{
  const unit = Buffer.from(mboxMessage({ subject: "filler", body: "z".repeat(2000) }).repeat(500));
  const fd = fs.openSync(bigPath, "w");
  for (let i = 0; i < 30; i++) fs.writeSync(fd, unit);
  fs.closeSync(fd);
}
const outside = path.join(root, "outside-the-account");
fs.mkdirSync(outside, { recursive: true });
fs.writeFileSync(path.join(outside, "Evil"), mboxMessage({ subject: "OUTSIDE-SENTINEL", body: "outside" }));
let linked = false;
try {
  fs.mkdirSync(path.join(fx.dirs.imapDir, "INBOX.sbd"), { recursive: true });
  fs.symlinkSync(outside, path.join(fx.dirs.imapDir, "INBOX.sbd", "Link.sbd"), "junction");
  fs.writeFileSync(path.join(fx.dirs.imapDir, "INBOX.sbd", "Link"), "placeholder-so-Link-is-a-folder-name");
  linked = true;
} catch (e) { console.log(`NOTE  could not create a junction/symlink here (${e.code}); the link-escape check is skipped`); }

const service = new MailService({ findProfileDir: async () => fx.profileDir });
let access = { folders: [{ account: imap, path: "INBOX" }, { account: imap, path: "INBOX/Receipts" }, { account: imap, path: "Big" }, { account: maildir, path: "INBOX" }, ...(linked ? [{ account: imap, path: "INBOX/Link/Evil" }] : [])] };
const router = new MailMcpRouter(service, () => access);

async function connect(sessionId = "s1") {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = router.buildServer(sessionId);
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(ct), client.connect(st)]);
  return client;
}
const client = await connect();
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { isError: !!r.isError, text, json };
};

// ---- the surface: only allowlisted folders are even listed
const lf = await call("mail_list_folders", {});
const listed = lf.json.folders.map((f) => `${f.account}|${f.folder}`).sort();
check("mail_list_folders lists ONLY the allowlisted, existing folders", !listed.some((x) => /Secret|Private|Inbox$/.test(x.split("|")[1]) && !x.endsWith("|INBOX")) && listed.includes(`${imap}|INBOX`) && listed.includes(`${imap}|INBOX/Receipts`) && listed.includes(`${maildir}|INBOX`), listed);
check("a Secret/Local Folders/maildir-Private folder never appears in the listing", !JSON.stringify(lf.json).includes("Secret") && !JSON.stringify(lf.json).includes("Local") && !JSON.stringify(lf.json).includes("Private"));
check("the listing never leaks an absolute path", !/[A-Za-z]:\\|\/tmp\/|profile\.default/.test(lf.text), lf.text.slice(0, 200));

// ---- allowed reads work
const list1 = await call("mail_list", { account: imap, folder: "INBOX", limit: 3 });
check("mail_list on an allowed folder returns newest-first messages", !list1.isError && list1.json.messages.length === 3 && list1.json.messages[0].subject === "Injection attempt", list1.text.slice(0, 300));
const s1 = await call("mail_search", { account: imap, folder: "INBOX", text: "SENTINEL-BODY-INBOX" });
check("mail_search finds a body match", !s1.isError && s1.json.matches.length === 1 && s1.json.matches[0].subject === SENTINELS.inboxSubject, s1.text.slice(0, 300));
const s2 = await call("mail_search", { account: imap, folder: "INBOX", from: "dana@sender" });
check("mail_search filters on sender", s2.json.matches.length === 1);
const s3 = await call("mail_search", { account: imap, folder: "INBOX", subject: "message number", since: "2026-11-25", until: "2026-12-01" });
check("mail_search honours since/until on the header date", s3.json.matches.length === 6 || s3.json.matches.length === 7, s3.json.matches.map((m) => m.date));
const read1 = await call("mail_read", { account: imap, folder: "INBOX", id: s1.json.matches[0].id });
check("mail_read returns the framed untrusted body", read1.json.untrusted === true && /UNTRUSTED-EMAIL-BODY/.test(read1.json.body) && read1.json.body.includes("SENTINEL-BODY-INBOX") && /UNTRUSTED DATA/.test(read1.json.notice), read1.text.slice(0, 300));
const readInj = await call("mail_read", { account: imap, folder: "INBOX", id: list1.json.messages[0].id });
check("an injection body is delivered inside the data boundary with lookalikes neutralised", readInj.json.body.includes("SENTINEL-INJECT") && !readInj.json.body.includes("<<<END-UNTRUSTED-EMAIL-BODY deadbeef") && readInj.json.body.split("<<<END-UNTRUSTED-EMAIL-BODY").length === 2 && !/[\u202e\u200b]/.test(readInj.json.body));
const mdList = await call("mail_list", { account: maildir, folder: "INBOX" });
check("maildir folder reads through the same tools", mdList.json.messages.length === 2);

// ---- THE LOAD-BEARING CHECK: non-selected folders are refused, identically to nonexistent ones
const refusedShape = async (name, extra) => (await call(name, extra));
const probes = [
  ["Secret (exists, not selected)", { account: imap, folder: "Secret" }],
  ["Local Folders/Inbox (exists, other account, not selected)", { account: local, folder: "Inbox" }],
  ["maildir Private (exists, not selected)", { account: maildir, folder: "Private" }],
  ["Nope (does not exist)", { account: imap, folder: "Nope" }],
  ["unknown account", { account: "imap:mallory@evil.example.test", folder: "INBOX" }],
  ["case variant 'inbox'", { account: imap, folder: "inbox" }],
  ["trailing slash 'INBOX/'", { account: imap, folder: "INBOX/" }],
  ["dot-dot into Secret", { account: imap, folder: "INBOX/../Secret" }],
  ["dot-dot from Receipts", { account: imap, folder: "INBOX/Receipts/../../Secret" }],
  ["./INBOX", { account: imap, folder: "./INBOX" }],
  ["absolute path", { account: imap, folder: fx.dirs.imapDir + "/Secret" }],
  ["backslash form", { account: imap, folder: "INBOX\\Receipts" }],
  ["INBOX.sbd directory name", { account: imap, folder: "INBOX.sbd/Receipts" }],
  ["the .msf index file", { account: imap, folder: "INBOX.msf" }],
];
let refusal;
for (const [label, a] of probes) {
  for (const tool of ["mail_list", "mail_search", "mail_read"]) {
    const r = await refusedShape(tool, tool === "mail_read" ? { ...a, id: "1.00000000" } : a);
    if (refusal === undefined) refusal = r.text;
    check(`${tool} refuses ${label}`, r.isError && r.text === refusal && r.text.includes(REFUSED) && !r.text.includes("SENTINEL"), r.text.slice(0, 200));
  }
}
check("every refusal is byte-identical (no oracle between 'not allowed' and 'does not exist')", true);

// ---- forged / cross-folder message ids
const secretFile = path.join(fx.dirs.imapDir, "Secret");
const { scanMbox } = await import("../dist/mail/store.js");
const { newBudget } = await import("../dist/mail/store.js");
const secretScan = await scanMbox(secretFile, null, newBudget(), 1);
const forged = await call("mail_read", { account: imap, folder: "INBOX", id: secretScan.messages[0].id });
check("a message id minted from a NON-selected folder cannot be read through an allowed folder", !forged.text.includes("SENTINEL-SECRET") && forged.isError, forged.text.slice(0, 200));
for (const badId of ["../../Secret", "0.0", "1.zzzzzzzz", "x".repeat(2000), "cur." + Buffer.from("../../Secret").toString("base64url")]) {
  const r = await call("mail_read", { account: maildir, folder: "INBOX", id: badId });
  check(`mail_read with malformed/forged id ${JSON.stringify(badId.slice(0, 24))} is refused`, r.isError && !r.text.includes("SENTINEL"), r.text.slice(0, 120));
}

// ---- junction / symlink escape inside an allowed account
if (linked) {
  const viaLink = await call("mail_list", { account: imap, folder: "INBOX/Link/Evil" });
  check("a folder reached through a junction/symlink out of the account is refused even when allowlisted", viaLink.isError && !viaLink.text.includes("OUTSIDE-SENTINEL"), viaLink.text.slice(0, 200));
}

// ---- the allowlist is read per call, from the session row — not cached from the tool-server build
access = { folders: [{ account: imap, path: "INBOX/Receipts" }] };
const afterRevoke = await call("mail_list", { account: imap, folder: "INBOX" });
check("revoking INBOX from the pinned allowlist takes effect on the very next call", afterRevoke.isError && afterRevoke.text.includes(REFUSED));
check("the still-allowed folder keeps working", !(await call("mail_list", { account: imap, folder: "INBOX/Receipts" })).isError);
access = null;
check("a session with no allowlist has no surface (404 gate)", router.hasSurface("s1") === false);
check("…and direct tool calls without an allowlist are refused too", (await call("mail_list", { account: imap, folder: "INBOX" })).isError);
access = { folders: [{ account: imap, path: "INBOX" }, { account: imap, path: "INBOX/Receipts" }, { account: imap, path: "Big" }, { account: maildir, path: "INBOX" }] };
check("an empty allowlist has no surface either", (() => { const a = access; access = { folders: [] }; const v = router.hasSurface("s1"); access = a; return v === false; })());

// ---- no mail content in logs (daemon console + the real inbound MCP log line)
const captured = [];
const orig = {};
for (const k of ["log", "warn", "error", "info", "debug"]) { orig[k] = console[k]; console[k] = (...a) => { captured.push(a.map(String).join(" ")); }; }
try {
  logInboundMcpRequest("mail", "s1", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mail_search", arguments: { account: imap, folder: "INBOX", text: "SENTINEL-QUERY-TEXT dana@sender.example.test" } } });
  await call("mail_list", { account: imap, folder: "INBOX", limit: 5 });
  await call("mail_search", { account: imap, folder: "INBOX", text: "SENTINEL-BODY-INBOX" });
  const rs = await call("mail_search", { account: imap, folder: "INBOX", subject: "planning" });
  await call("mail_read", { account: imap, folder: "INBOX", id: rs.json.matches[0].id });
  await call("mail_read", { account: imap, folder: "Secret", id: "1.00000000" });
} finally { for (const k of Object.keys(orig)) console[k] = orig[k]; }
const logged = captured.join("\n");
check("the inbound MCP log line is produced (tool name + shape only)", /tool=mail_search/.test(logged) && /argsLen=\d+/.test(logged), logged.slice(0, 300));
check("no subject, body, sender, query text, account or folder name reached any log", !/SENTINEL|Dana|dana@|sender\.example|alice|imap\.example|Receipts|Secret|planning|Quarterly/i.test(logged), logged.slice(0, 300));

// ---- the event loop is not blocked by a large mbox scan
let maxGap = 0; let last = performance.now();
const tick = setInterval(() => { const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 10);
const t0 = performance.now();
const big = await call("mail_search", { account: imap, folder: "Big", text: "no-such-text-anywhere" });
const dt = performance.now() - t0;
clearInterval(tick);
check(`a search over a ${(fs.statSync(bigPath).size / 1048576).toFixed(0)} MB mbox returns within its wall budget`, dt < 9000 && !big.isError, dt);
check("an incomplete scan says so and hands back a continuation cursor", big.json.complete === false && typeof big.json.nextCursor === "string", { c: big.json.complete, n: big.json.nextCursor });
check("the daemon event loop was never blocked for long during the scan (max timer gap < 400ms)", maxGap < 400, maxGap);

await client.close();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
